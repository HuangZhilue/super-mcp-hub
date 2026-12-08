import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { ConfigStore, ConfigValidationError, type HubConfig } from './core/config.store.js';
import { HubDatabase } from './core/db.js';
import { EnvValidationError, getEnv, type HubEnv } from './core/env.js';
import { createLogger } from './core/logger.js';
import {
  DoctorService,
  type DoctorCheck,
  type DoctorReport,
  type DoctorStatus,
} from './modules/doctor/doctor.service.js';
import { McpPoolService } from './modules/mcp-pool/mcp-pool.service.js';

/**
 * `npm run doctor` — Phase 5 one-click health report.
 *
 * Runs the shared `DoctorService` engine (the same code path as
 * `GET /api/admin/doctor`) and prints a colour-coded terminal report.
 */

export const ANSI = {
  reset: '\u001b[0m',
  bold: '\u001b[1m',
  dim: '\u001b[2m',
  red: '\u001b[31m',
  green: '\u001b[32m',
  yellow: '\u001b[33m',
  cyan: '\u001b[36m',
  gray: '\u001b[90m',
} as const;

const STATUS_STYLE: Record<DoctorStatus, { icon: string; color: string; label: string }> = {
  pass: { icon: '✔', color: ANSI.green, label: 'PASS' },
  warn: { icon: '▲', color: ANSI.yellow, label: 'WARN' },
  fail: { icon: '✖', color: ANSI.red, label: 'FAIL' },
};

export interface DoctorCliOptions {
  color?: boolean;
  /** Skip the public HTTPS probe (offline / CI). */
  offline?: boolean;
  env?: HubEnv;
  config?: HubConfig;
  db?: HubDatabase;
  mcpPool?: McpPoolService;
}

export interface DoctorCliResult {
  ok: boolean;
  report: DoctorReport;
  lines: string[];
}

function paint(text: string, color: string, enabled: boolean): string {
  return enabled ? `${color}${text}${ANSI.reset}` : text;
}

export function formatCheck(check: DoctorCheck, color: boolean): string[] {
  const style = STATUS_STYLE[check.status];
  const head = `${paint(`${style.icon} ${style.label}`, style.color, color)}  ${paint(
    check.name,
    ANSI.bold,
    color,
  )}`;
  const lines = [`${head}${paint(`  · ${check.detail}`, ANSI.dim, color)}`];
  if (check.hint) lines.push(`          ${paint(`↳ ${check.hint}`, ANSI.gray, color)}`);
  return lines;
}

export function formatReport(report: DoctorReport, color: boolean): string[] {
  const lines: string[] = [];
  lines.push(paint('Super MCP Hub — doctor 一键体检', ANSI.bold + ANSI.cyan, color));
  lines.push(paint(`root: ${path.resolve(process.cwd())}`, ANSI.gray, color));
  lines.push(paint('-'.repeat(78), ANSI.gray, color));
  for (const check of report.checks) {
    lines.push(...formatCheck(check, color));
  }
  lines.push(paint('-'.repeat(78), ANSI.gray, color));

  const overallColor =
    report.overall === 'pass' ? ANSI.green : report.overall === 'warn' ? ANSI.yellow : ANSI.red;
  lines.push(
    `${paint(`总体结果: ${report.overall.toUpperCase()}`, ANSI.bold + overallColor, color)}  ${paint(
      `${report.summary.pass} pass · ${report.summary.warn} warn · ${report.summary.fail} fail · ${report.durationMs}ms`,
      ANSI.dim,
      color,
    )}`,
  );
  return lines;
}

function singleCheckReport(
  id: string,
  name: string,
  detail: string,
  hint: string,
): DoctorReport {
  return {
    overall: 'fail',
    checkedAt: Date.now(),
    durationMs: 0,
    checks: [{ id, name, status: 'fail', detail, hint }],
    summary: { pass: 0, warn: 0, fail: 1 },
  };
}

export async function runDoctor(options: DoctorCliOptions = {}): Promise<DoctorCliResult> {
  const color = options.color ?? (process.stdout.isTTY === true && process.env.NO_COLOR === undefined);

  let env: HubEnv;
  try {
    env = options.env ?? getEnv();
  } catch (error) {
    // Even a broken .env must produce a report instead of a crash.
    const detail =
      error instanceof EnvValidationError ? error.issues.join('; ') : String(error);
    const report = singleCheckReport(
      'env',
      '环境变量 (.env)',
      detail,
      '复制 .env.example 为 .env 并填写 HUB_PUBLIC_URL / 密钥。',
    );
    return { ok: false, report, lines: formatReport(report, color) };
  }

  let config: HubConfig;
  if (options.config) {
    config = options.config;
  } else {
    const store = new ConfigStore({ configPath: env.configPath });
    try {
      config = (await store.ensureInitialized()).config;
    } catch (error) {
      const detail =
        error instanceof ConfigValidationError ? error.issues.join('; ') : String(error);
      const report = singleCheckReport(
        'config',
        'hub.config.json',
        detail,
        '修正 JSON 语法或字段类型后重试。',
      );
      return { ok: false, report, lines: formatReport(report, color) };
    }
  }

  const ownedDbs: HubDatabase[] = [];
  const ownedPools: McpPoolService[] = [];
  let db = options.db;
  if (!db) {
    db = new HubDatabase({ dbPath: env.dbPath });
    ownedDbs.push(db);
  }
  let mcpPool = options.mcpPool;
  if (!mcpPool) {
    mcpPool = new McpPoolService({
      getConfig: () => config,
      logger: createLogger({ level: 'error', sink: () => {} }),
    });
    ownedPools.push(mcpPool);
  }

  try {
    const doctor = new DoctorService({
      env,
      getConfig: () => config,
      db,
      mcpPool,
      logger: createLogger({ level: 'error', sink: () => {} }),
      ...(options.offline ? { skipNetwork: true } : {}),
    });
    const report = await doctor.run();
    return { ok: report.overall !== 'fail', report, lines: formatReport(report, color) };
  } finally {
    await Promise.all(ownedPools.map((pool) => pool.dispose().catch(() => {})));
    for (const owned of ownedDbs) owned.close();
  }
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const color = !args.has('--no-color') && process.env.NO_COLOR === undefined;
  const { ok, lines } = await runDoctor({ color, offline: args.has('--offline') });
  console.log(lines.join('\n'));
  process.exit(ok ? 0 : 1);
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().catch((error: unknown) => {
    console.error('doctor crashed:', error instanceof Error ? error.message : error);
    process.exit(1);
  });
}