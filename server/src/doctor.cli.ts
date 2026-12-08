import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { getEnv, EnvValidationError, type HubEnv } from './core/env.js';
import { ConfigStore, ConfigValidationError, type HubConfig } from './core/config.store.js';
import { HubDatabase } from './core/db.js';

/**
 * Phase 0 `doctor`: validates the local foundation (env → config → SQLite) and
 * prints a structured report. The full network / OAuth / MCP health engine
 * lands in Phase 5; this entry point keeps `npm run doctor` usable from day one.
 */

type CheckStatus = 'ok' | 'warn' | 'fail';

interface CheckResult {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
}

const ICONS: Record<CheckStatus, string> = { ok: '[ OK ]', warn: '[WARN]', fail: '[FAIL]' };

function checkNodeVersion(): CheckResult {
  const required: [number, number] = [22, 13];
  const current = process.versions.node.split('.').map((part) => Number(part));
  const major = current[0] ?? 0;
  const minor = current[1] ?? 0;
  const ok = major > required[0] || (major === required[0] && minor >= required[1]);
  return {
    id: 'node',
    label: 'Node.js runtime',
    status: ok ? 'ok' : 'fail',
    detail: `v${process.versions.node} (requires >= ${required[0]}.${required[1]})`,
  };
}

function checkEnv(): { check: CheckResult; env?: HubEnv } {
  try {
    const env = getEnv();
    const missingSecrets = [
      env.oauthClientId ? null : 'OAUTH_CLIENT_ID',
      env.hubMasterPassword ? null : 'HUB_MASTER_PASSWORD',
    ].filter((item): item is string => item !== null);

    return {
      env,
      check: {
        id: 'env',
        label: 'Environment variables (.env)',
        status: missingSecrets.length === 0 ? 'ok' : 'warn',
        detail:
          missingSecrets.length === 0
            ? `public=${env.hubPublicUrl} gateway=${env.gatewayPort} admin=${env.adminPort}`
            : `optional not set yet: ${missingSecrets.join(', ')} (needed from Phase 1)`,
      },
    };
  } catch (error) {
    const detail =
      error instanceof EnvValidationError ? error.issues.join('; ') : error instanceof Error ? error.message : String(error);
    return { check: { id: 'env', label: 'Environment variables (.env)', status: 'fail', detail } };
  }
}

async function checkConfig(env?: HubEnv): Promise<{ check: CheckResult; config?: HubConfig }> {
  try {
    const store = new ConfigStore({ configPath: env?.configPath ?? getEnv().configPath });
    const { created } = await store.ensureInitialized();
    const config = await store.load();
    const active = config.profiles[config.activeProfile];
    return {
      config,
      check: {
        id: 'config',
        label: `hub.config.json${created ? ' (initialised)' : ''}`,
        status: config.workspaceRoots.length === 0 ? 'warn' : 'ok',
        detail: `${store.configPath} · exposeMode=${config.exposeMode} codingMode=${config.codingMode} profile=${config.activeProfile} tools=${active?.enabledBuiltinTools.length ?? 0}${
          config.workspaceRoots.length === 0 ? ' · workspaceRoots is empty' : ''
        }`,
      },
    };
  } catch (error) {
    const detail =
      error instanceof ConfigValidationError ? error.issues.join('; ') : error instanceof Error ? error.message : String(error);
    return { check: { id: 'config', label: 'hub.config.json', status: 'fail', detail } };
  }
}

function checkDatabase(env?: HubEnv): CheckResult {
  let db: HubDatabase | undefined;
  try {
    db = new HubDatabase({ dbPath: env?.dbPath });
    const schema = db.verifySchema();
    const stats = db.stats();
    if (!schema.ok) {
      return {
        id: 'sqlite',
        label: 'SQLite (node:sqlite)',
        status: 'fail',
        detail: `missing tables: ${schema.missing.join(', ')}`,
      };
    }
    return {
      id: 'sqlite',
      label: 'SQLite (node:sqlite)',
      status: 'ok',
      detail: `${db.dbPath} · ${stats.map((row) => `${row.table}=${row.rows}`).join(' ')}`,
    };
  } catch (error) {
    return {
      id: 'sqlite',
      label: 'SQLite (node:sqlite)',
      status: 'fail',
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    db?.close();
  }
}

function checkPortIsolation(): CheckResult {
  try {
    const env = getEnv();
    return {
      id: 'ports',
      label: 'Dual-port isolation',
      status: env.gatewayPort === env.adminPort ? 'fail' : 'ok',
      detail: `gateway=${env.gatewayPort} (FRP-facing) · admin=${env.adminPort} (loopback only)`,
    };
  } catch {
    return { id: 'ports', label: 'Dual-port isolation', status: 'fail', detail: 'cannot resolve ports from env' };
  }
}

export async function runDoctor(): Promise<{ ok: boolean; results: CheckResult[] }> {
  const nodeCheck = checkNodeVersion();
  const { check: envCheck, env } = checkEnv();
  const { check: configCheck } = await checkConfig(env);

  const results: CheckResult[] = [nodeCheck, envCheck, checkPortIsolation(), configCheck, checkDatabase(env)];
  const ok = results.every((result) => result.status !== 'fail');
  return { ok, results };
}

async function main(): Promise<void> {
  const started = Date.now();
  const { ok, results } = await runDoctor();

  console.log('Super MCP Hub — doctor (Phase 0 foundation checks)');
  console.log(`root: ${path.resolve(process.cwd())}`);
  console.log('-'.repeat(72));
  for (const result of results) {
    console.log(`${ICONS[result.status]} ${result.label}: ${result.detail}`);
  }
  console.log('-'.repeat(72));
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${results.filter((r) => r.status === 'ok').length} ok, ${
    results.filter((r) => r.status === 'warn').length
  } warn, ${results.filter((r) => r.status === 'fail').length} fail · ${Date.now() - started}ms`);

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