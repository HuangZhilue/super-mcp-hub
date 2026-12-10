/**
 * Phase 5 — one-click `doctor` health engine.
 *
 * Produces a structured, machine-readable report:
 *   `{ overall: "pass" | "warn" | "fail", checks: [{ id, name, status, detail, hint? }] }`
 *
 * Every probe is injectable so tests (and the CLI) can run the engine without
 * binding real ports or reaching the internet.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import type { HubConfig } from '../../core/config.store.js';
import { resolveCodingMode } from '../../core/config.store.js';
import type { HubDatabase } from '../../core/db.js';
import type { HubEnv } from '../../core/env.js';
import { redactText, rootLogger, type Logger } from '../../core/logger.js';
import { findFrpcBinary, resolveFrpcSettings } from '../frpc/frpc.config.js';
import type { FrpcSupervisor } from '../frpc/frpc.supervisor.js';
import type { McpPoolService } from '../mcp-pool/mcp-pool.service.js';

export type DoctorStatus = 'pass' | 'warn' | 'fail';
export type DoctorOverall = DoctorStatus;

export interface DoctorCheck {
  id: string;
  name: string;
  status: DoctorStatus;
  detail: string;
  hint?: string;
}

export interface DoctorReport {
  overall: DoctorOverall;
  checkedAt: number;
  durationMs: number;
  checks: DoctorCheck[];
  summary: { pass: number; warn: number; fail: number };
}

export interface CommandProbe {
  available: boolean;
  version?: string;
  error?: string;
}

export interface HttpProbeResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body?: string;
}

export interface DoctorProbe {
  /** Runs `<command> --version` (or the given args). */
  runCommand?(command: string, args: string[]): Promise<CommandProbe>;
  /** Performs an HTTP request; defaults to global `fetch`. */
  http?(url: string, init?: { method?: string; timeoutMs?: number }): Promise<HttpProbeResponse>;
  /** Verifies the Gateway port rejects `/api/admin/*`. */
  gatewayIsolation?(baseUrl: string): Promise<{ status: number; ok: boolean; detail: string }>;
  /** True when the local SQLite file is writable. */
  sqliteWritable?(): { ok: boolean; detail: string };
    /** Overrides `frpc` discovery for the built-in FRP check (tests). */
    findBinary?: typeof findFrpcBinary;
}

export interface DoctorServiceOptions {
  env: HubEnv;
  getConfig: () => HubConfig;
  db?: HubDatabase;
  mcpPool?: McpPoolService;
    /** Built-in FRPC supervisor, when the caller has one. */
    frpcSupervisor?: FrpcSupervisor;
  logger?: Logger;
  now?: () => number;
  probe?: DoctorProbe;
  nodeVersion?: string;
  /** Public HTTPS probe timeout (default 4000 ms). */
  httpTimeoutMs?: number;
  /** Skip the external network probe (tests / offline runs). */
  skipNetwork?: boolean;
}

const REQUIRED_NODE: [number, number] = [22, 13];
const PUBLIC_PRM_ROOT_PATH = '/.well-known/oauth-protected-resource';
const PUBLIC_PRM_MCP_PATH = '/.well-known/oauth-protected-resource/mcp';
const TUNNEL_RETRY_HINT =
  'frpc 进程存活但登录失败（正在重试）：核对 FRPC_SERVER_ADDR / FRPC_SERVER_PORT / FRPC_TOKEN 与 VPS 侧 frps 是否可达。';
const PUBLIC_RFC8414_PATH = '/.well-known/oauth-authorization-server';

function isValidPrmBody(body: string | undefined): boolean {
  if (!body) return false;
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (
      typeof parsed.resource === 'string' &&
      Array.isArray(parsed.authorization_servers) &&
      parsed.authorization_servers.length > 0
    ) {
      return true;
    }
  } catch {
    /* fall through to legacy regex check */
  }
  return /authorization_servers|oauth/i.test(body);
}

function isValidRfc8414Body(body: string | undefined): boolean {
  if (!body) return false;
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (
      typeof parsed.issuer === 'string' &&
      typeof parsed.authorization_endpoint === 'string' &&
      typeof parsed.token_endpoint === 'string'
    ) {
      return true;
    }
  } catch {
    /* fall through */
  }
  return /authorization_endpoint|issuer/i.test(body);
}

function runVersionCommand(command: string, args: string[]): Promise<CommandProbe> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { windowsHide: true, timeout: 5_000, maxBuffer: 256 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') {
            resolve({ available: false, error: `${command} was not found on PATH` });
            return;
          }
          const text = (stdout || stderr || error.message || '').toString();
          if (text.trim() !== '') {
            resolve({ available: true, version: firstLine(text) });
            return;
          }
          resolve({ available: false, error: error.message });
          return;
        }
        resolve({ available: true, version: firstLine(String(stdout || stderr || '')) });
      },
    );
  });
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/).find((item) => item.trim() !== '') ?? '';
  return line.trim().slice(0, 200);
}

async function defaultHttp(
  url: string,
  init?: { method?: string; timeoutMs?: number },
): Promise<HttpProbeResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init?.timeoutMs ?? 4_000);
  timer.unref?.();
  try {
    const res = await fetch(url, {
      method: init?.method ?? 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: { 'user-agent': 'super-mcp-hub-doctor' },
    });
    const headers: Record<string, string | string[] | undefined> = {};
    res.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const text = init?.method === 'HEAD' ? '' : await res.text().catch(() => '');
    return { status: res.status, headers, body: text };
  } finally {
    clearTimeout(timer);
  }
}

/** Parses `v22.13.0` → `[22, 13]`; returns `[0, 0]` when unparsable. */
export function parseNodeVersion(version: string): [number, number, number] {
  const match = /v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return [0, 0, 0];
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isNodeVersionSupported(version: string): boolean {
  const [major, minor] = parseNodeVersion(version);
  return major > REQUIRED_NODE[0] || (major === REQUIRED_NODE[0] && minor >= REQUIRED_NODE[1]);
}

function isWritableDirectory(dir: string): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.doctor-write-${process.pid}-${Date.now()}.tmp`);
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.rmSync(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

export class DoctorService {
  private readonly env: HubEnv;
  private readonly getConfig: () => HubConfig;
  private readonly db?: HubDatabase;
  private readonly mcpPool?: McpPoolService;
    private readonly frpcSupervisor?: FrpcSupervisor;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly probe: DoctorProbe;
  private readonly nodeVersion: string;
  private readonly httpTimeoutMs: number;
  private readonly skipNetwork: boolean;

  constructor(options: DoctorServiceOptions) {
    this.env = options.env;
    this.getConfig = options.getConfig;
    this.db = options.db;
    this.mcpPool = options.mcpPool;
        this.frpcSupervisor = options.frpcSupervisor;
    this.logger = options.logger ?? rootLogger.child('doctor');
    this.now = options.now ?? (() => Date.now());
    this.probe = options.probe ?? {};
    this.nodeVersion = options.nodeVersion ?? process.version;
    this.httpTimeoutMs = options.httpTimeoutMs ?? 4_000;
    this.skipNetwork = options.skipNetwork ?? false;
  }

  async run(): Promise<DoctorReport> {
    const started = this.now();
    const checks: DoctorCheck[] = [];

    checks.push(this.checkNode());
    checks.push(this.checkSqlite());
    checks.push(await this.checkPorts());
    checks.push(await this.checkTools());

    const workspaceChecks = await this.checkWorkspaces();
    checks.push(...workspaceChecks);

    checks.push(await this.checkPublicHttps());
    checks.push(await this.checkExternalMcps());
        checks.push(await this.checkFrpc());

    const durationMs = Math.max(0, this.now() - started);
    const summary = {
      pass: checks.filter((c) => c.status === 'pass').length,
      warn: checks.filter((c) => c.status === 'warn').length,
      fail: checks.filter((c) => c.status === 'fail').length,
    };
    const overall: DoctorOverall = summary.fail > 0 ? 'fail' : summary.warn > 0 ? 'warn' : 'pass';

    this.logger.info('doctor run finished', { overall, ...summary, durationMs });
    return { overall, checkedAt: started, durationMs, checks, summary };
  }

  /* ------------------------------------------------------------------------ */
  /* 1. Node + SQLite                                                         */
  /* ------------------------------------------------------------------------ */

  private checkNode(): DoctorCheck {
    const supported = isNodeVersionSupported(this.nodeVersion);
    return {
      id: 'node',
      name: 'Node.js 运行时 (>= 22.13)',
      status: supported ? 'pass' : 'fail',
      detail: `${this.nodeVersion} · 需要 >= ${REQUIRED_NODE[0]}.${REQUIRED_NODE[1]}`,
      ...(supported
        ? {}
        : {
            hint: '请升级 Node.js LTS 至 22.13 或更高版本（sqlite 与 SDK 均依赖新运行时特性）。',
          }),
    };
  }

  private checkSqlite(): DoctorCheck {
    if (this.probe.sqliteWritable) {
      const result = this.probe.sqliteWritable();
      return {
        id: 'sqlite',
        name: 'SQLite 数据库可写',
        status: result.ok ? 'pass' : 'fail',
        detail: result.detail,
        ...(result.ok ? {} : { hint: '检查 data/ 目录权限，确认没有其他进程独占 hub.sqlite。' }),
      };
    }

    if (!this.db || this.db.isClosed) {
      return {
        id: 'sqlite',
        name: 'SQLite 数据库可写',
        status: 'fail',
        detail: '数据库未初始化',
        hint: '启动一次 Hub（npm start）以初始化 data/hub.sqlite。',
      };
    }

    try {
      const schema = this.db.verifySchema();
      if (!schema.ok) {
        return {
          id: 'sqlite',
          name: 'SQLite 数据库可写',
          status: 'fail',
          detail: `缺少数据表: ${schema.missing.join(', ')}`,
          hint: '删除 data/hub.sqlite 后重新启动以重建表结构。',
        };
      }
      const marker = `doctor-${this.now()}`;
      this.db.run(
        'INSERT INTO audit_logs (ts, level, event, ok, result_summary) VALUES (?, ?, ?, ?, ?)',
        [this.now(), 'info', 'doctor.sqlite_probe', 1, marker],
      );
      this.db.run('DELETE FROM audit_logs WHERE event = ? AND result_summary = ?', [
        'doctor.sqlite_probe',
        marker,
      ]);
      const stats = this.db.stats();
      return {
        id: 'sqlite',
        name: 'SQLite 数据库可写',
        status: 'pass',
        detail: `${this.db.dbPath} · ${stats.map((s) => `${s.table}=${s.rows}`).join(' ')}`,
      };
    } catch (error) {
      return {
        id: 'sqlite',
        name: 'SQLite 数据库可写',
        status: 'fail',
        detail: redactText(error instanceof Error ? error.message : String(error)),
        hint: '确认 data/ 目录可写，且 hub.sqlite 未被其他进程锁定。',
      };
    }
  }

  /* ------------------------------------------------------------------------ */
  /* 2. Dual ports + gateway isolation                                        */
  /* ------------------------------------------------------------------------ */

  private async checkPorts(): Promise<DoctorCheck> {
    const gatewayPort = this.env.gatewayPort;
    const adminPort = this.env.adminPort;

    if (gatewayPort === adminPort) {
      return {
        id: 'ports',
        name: '双端口监听与 3333 隔离',
        status: 'fail',
        detail: `GATEWAY_PORT 与 ADMIN_PORT 相同 (${gatewayPort})`,
        hint: '两个端口必须不同：Gateway 对外，Admin 仅本机。',
      };
    }

    const gatewayBase = `http://127.0.0.1:${gatewayPort}`;
    const adminBase = `http://127.0.0.1:${adminPort}`;
    const http = this.probe.http ?? defaultHttp;

    let gatewayHealth: HttpProbeResponse | undefined;
    let adminHealth: HttpProbeResponse | undefined;
    try {
      gatewayHealth = await http(`${gatewayBase}/health`, { timeoutMs: 2_000 });
    } catch {
      gatewayHealth = undefined;
    }
    try {
      adminHealth = await http(`${adminBase}/health`, { timeoutMs: 2_000 });
    } catch {
      adminHealth = undefined;
    }

    const gatewayUp = gatewayHealth?.status === 200;
    const adminUp = adminHealth?.status === 200;

    if (!gatewayUp && !adminUp) {
      return {
        id: 'ports',
        name: '双端口监听与 3333 隔离',
        status: 'warn',
        detail: `Gateway ${gatewayPort} 与 Admin ${adminPort} 当前均未监听`,
        hint: '未运行时无法验证隔离；启动服务后再运行一次 doctor。',
      };
    }

    const isolation = this.probe.gatewayIsolation
      ? await this.probe.gatewayIsolation(gatewayBase)
      : await this.defaultIsolationProbe(http, gatewayBase);

    const details = [
      `gateway:${gatewayPort}=${gatewayUp ? 'up' : 'down'}`,
      `admin:${adminPort}=${adminUp ? 'up' : 'down'}`,
      `3333 /api/admin/overview=${isolation.status}`,
    ].join(' · ');

    if (!isolation.ok) {
      return {
        id: 'ports',
        name: '双端口监听与 3333 隔离',
        status: 'fail',
        detail: details,
        hint: '安全红线被突破：Gateway 端口返回了管理 API。检查是否误把 admin 路由挂到 3333。',
      };
    }

    if (!gatewayUp || !adminUp) {
      return {
        id: 'ports',
        name: '双端口监听与 3333 隔离',
        status: 'warn',
        detail: details,
        hint: gatewayUp
          ? 'Admin 控制台未监听：启动 npm start 后访问 http://127.0.0.1:3334。'
          : 'Gateway 未监听：FRP 穿透会失败，确认服务已启动。',
      };
    }

    return {
      id: 'ports',
      name: '双端口监听与 3333 隔离',
      status: 'pass',
      detail: `${details} · 隔离已生效`,
    };
  }

  private async defaultIsolationProbe(
    http: (url: string, init?: { method?: string; timeoutMs?: number }) => Promise<HttpProbeResponse>,
    gatewayBase: string,
  ): Promise<{ status: number; ok: boolean; detail: string }> {
    try {
      const res = await http(`${gatewayBase}/api/admin/overview`, { timeoutMs: 2_000 });
      return {
        status: res.status,
        ok: res.status === 404,
        detail: res.status === 404 ? '404 as expected' : `expected 404, got ${res.status}`,
      };
    } catch (error) {
      return {
        status: 0,
        ok: false,
        detail: redactText(error instanceof Error ? error.message : String(error)),
      };
    }
  }

  /* ------------------------------------------------------------------------ */
  /* 3. Local CLI tools                                                       */
  /* ------------------------------------------------------------------------ */

  private async checkTools(): Promise<DoctorCheck> {
    const run = this.probe.runCommand ?? runVersionCommand;
    const [git, rg] = await Promise.all([run('git', ['--version']), run('rg', ['--version'])]);

    const parts: string[] = [];
    if (git.available) parts.push(`git: ${git.version ?? 'ok'}`);
    else parts.push(`git: 不可用${git.error ? ` (${git.error})` : ''}`);
    if (rg.available) parts.push(`rg: ${rg.version ?? 'ok'}`);
    else parts.push(`rg: 不可用（将退化为纯 Node 搜索）`);

    if (!git.available) {
      return {
        id: 'tools',
        name: '本地 git / rg 可用性',
        status: 'fail',
        detail: parts.join(' · '),
        hint: 'git_checkpoint / git_diff / git_commit 依赖 git，请安装 Git for Windows 并加入 PATH。',
      };
    }
    if (!rg.available) {
      return {
        id: 'tools',
        name: '本地 git / rg 可用性',
        status: 'warn',
        detail: parts.join(' · '),
        hint: '建议安装 ripgrep 以加速 fs_search（无 rg 时会自动降级）。',
      };
    }
    return { id: 'tools', name: '本地 git / rg 可用性', status: 'pass', detail: parts.join(' · ') };
  }

  /* ------------------------------------------------------------------------ */
  /* 4. workspaceRoots + Git status                                           */
  /* ------------------------------------------------------------------------ */

  private async checkWorkspaces(): Promise<DoctorCheck[]> {
    const config = this.getConfig();
    const roots = config.workspaceRoots;

    if (roots.length === 0) {
      return [
        {
          id: 'workspaces',
          name: '工作区白名单',
          status: 'warn',
          detail: 'workspaceRoots 为空：所有 fs_* / git_* / exec_* 调用都会被拒绝',
          hint: '在 Admin 控制台「安全策略」中添加至少一个项目目录。',
        },
      ];
    }

    const run = this.probe.runCommand ?? runVersionCommand;
    const missing: string[] = [];
    const notRepo: string[] = [];

    for (const root of roots) {
      if (!isDirectory(root)) {
        missing.push(root);
        continue;
      }
          // `git -C <dir> rev-parse --is-inside-work-tree` prints `true` inside a work tree.
      const res = await run('git', ['-C', root, 'rev-parse', '--is-inside-work-tree']);
          if (!res.available || (res.version ?? '').trim() !== 'true') {
            notRepo.push(root);
      }
    }

    const checks: DoctorCheck[] = [];

    if (missing.length > 0) {
      checks.push({
        id: 'workspaces',
        name: '工作区白名单',
        status: 'fail',
        detail: `${roots.length} 个目录中 ${missing.length} 个不存在: ${missing.join(', ')}`,
        hint: '修正或移除 hub.config.json 中失效的 workspaceRoots 条目。',
      });
    } else {
      checks.push({
        id: 'workspaces',
        name: '工作区白名单',
        status: 'pass',
        detail: `${roots.length} 个目录均存在 · codingMode=${resolveCodingMode(config)}`,
      });
    }

    if (notRepo.length > 0) {
      checks.push({
        id: 'git-repos',
        name: '工作区 Git 初始化',
        status: 'warn',
        detail: `${notRepo.length} 个目录不是 Git 仓库: ${notRepo.join(', ')}`,
        hint: '对非 Git 目录执行 git init 后，才能使用 git_checkpoint / git_commit / Diff 审阅提交。',
      });
    } else {
      checks.push({
        id: 'git-repos',
        name: '工作区 Git 初始化',
        status: 'pass',
        detail: `${roots.length} 个目录均为 Git 工作区`,
      });
    }

    return checks;
  }

  /* ------------------------------------------------------------------------ */
  /* 5. Public HTTPS reachability                                             */
  /* ------------------------------------------------------------------------ */

  private async checkPublicHttps(): Promise<DoctorCheck> {
    const publicUrl = (this.getConfig().publicBaseUrl ?? this.env.hubPublicUrl).replace(/\/+$/, '');
    const name = '公网 HTTPS 穿透自检';

    if (this.skipNetwork) {
      return {
        id: 'public-https',
        name,
        status: 'warn',
        detail: `已跳过网络探测 (${publicUrl})`,
        hint: 'doctor 运行时添加 --offline 可跳过公网探测。',
      };
    }

    let parsed: URL;
    try {
      parsed = new URL(publicUrl);
    } catch {
      return {
        id: 'public-https',
        name,
        status: 'warn',
        detail: `publicBaseUrl 无效: ${publicUrl}`,
        hint: '在 hub.config.json 或 .env 中填写正确的 HTTPS 域名。',
      };
    }

    if (parsed.protocol !== 'https:') {
      return {
        id: 'public-https',
        name,
        status: 'warn',
        detail: `HUB_PUBLIC_URL 不是 HTTPS (${publicUrl})：Gemini 远程连接器必须使用 HTTPS`,
        hint: '通过 VPS Nginx + 证书，或 Cloudflare Tunnel 暴露 HTTPS 入口。',
      };
    }

    const http = this.probe.http ?? defaultHttp;
    const timeout = this.httpTimeoutMs;

    const safe = async (
      url: string,
      init?: { method?: string; timeoutMs?: number },
    ): Promise<HttpProbeResponse | { error: string }> => {
      try {
        return await http(url, init);
      } catch (error) {
        return { error: redactText(error instanceof Error ? error.message : String(error)) };
      }
    };

    const [prmRoot, prmMcp, mcpHead, rfc8414] = await Promise.all([
      safe(`${publicUrl}${PUBLIC_PRM_ROOT_PATH}`, { timeoutMs: timeout }),
      safe(`${publicUrl}${PUBLIC_PRM_MCP_PATH}`, { timeoutMs: timeout }),
      safe(`${publicUrl}/mcp`, { method: 'HEAD', timeoutMs: timeout }),
      safe(`${publicUrl}${PUBLIC_RFC8414_PATH}`, { timeoutMs: timeout }),
    ]);

    const prmRootOk = 'status' in prmRoot && prmRoot.status === 200 && isValidPrmBody(prmRoot.body);
    const prmMcpOk = 'status' in prmMcp && prmMcp.status === 200 && isValidPrmBody(prmMcp.body);
    const prmOk = prmRootOk && prmMcpOk;
    const rfcOk = 'status' in rfc8414 && rfc8414.status === 200 && isValidRfc8414Body(rfc8414.body);
    const authHeader =
      'headers' in mcpHead
        ? mcpHead.headers['www-authenticate']
        : undefined;
    const authText = Array.isArray(authHeader) ? authHeader.join(',') : (authHeader ?? '');
    const mcpOk = 'status' in mcpHead && mcpHead.status === 401 && /Bearer/i.test(authText);

    const detailParts = [
      `PRM=${'status' in prmRoot ? prmRoot.status : `ERR(${prmRoot.error})`}`,
      `PRM/mcp=${'status' in prmMcp ? prmMcp.status : `ERR(${prmMcp.error})`}`,
      `RFC8414=${'status' in rfc8414 ? rfc8414.status : `ERR(${rfc8414.error})`}`,
      `HEAD /mcp=${'status' in mcpHead ? mcpHead.status : `ERR(${mcpHead.error})`}`,
    ].join(' · ');

    const unreachable =
      !('status' in prmRoot) &&
      !('status' in prmMcp) &&
      !('status' in mcpHead) &&
      !('status' in rfc8414);

    if (unreachable) {
      return {
        id: 'public-https',
        name,
        status: 'warn',
        detail: `公网入口不可达 (${publicUrl}) · ${detailParts}`,
        hint: '检查 FRP 客户端/服务端与 VPS Nginx 反向代理，确认 443 → 127.0.0.1:3333 的映射。',
      };
    }

    if (prmOk && rfcOk && mcpOk) {
      return {
        id: 'public-https',
        name,
        status: 'pass',
        detail: `${publicUrl} · ${detailParts} · 401 + WWW-Authenticate 正常`,
      };
    }

    return {
      id: 'public-https',
      name,
      status: 'fail',
      detail: `${publicUrl} · ${detailParts}`,
      hint: [
        !prmOk ? 'PRM 端点应返回 200 且包含 OAuth 元数据。' : '',
        !rfcOk ? 'RFC 8414 元数据应返回 200。' : '',
        !mcpOk ? 'HEAD /mcp 应返回 401 并带 WWW-Authenticate: Bearer。' : '',
        '如果未开启穿透，忽略此项；否则按 FRP/Nginx 排查速查表逐项核对。',
      ]
        .filter((item) => item !== '')
        .join(' '),
    };
  }

  /* ------------------------------------------------------------------------ */
  /* 6. External MCP liveness                                                 */
  /* ------------------------------------------------------------------------ */

  private async checkExternalMcps(): Promise<DoctorCheck> {
    const config = this.getConfig();
    const name = '已启用外部 MCP 探活';
    const profile = config.profiles[config.activeProfile];
    const enabledServerIds = profile
      ? Object.entries(profile.enabledMcpServers)
          .filter(([, whitelist]) => whitelist === '*' || whitelist.length > 0)
          .map(([serverId]) => serverId)
          .filter((serverId) => config.externalMcps[serverId]?.enabled !== false)
      : [];

    if (enabledServerIds.length === 0) {
      return {
        id: 'external-mcps',
        name,
        status: 'pass',
        detail: `当前 Profile "${config.activeProfile}" 未启用任何外部 MCP`,
      };
    }

    if (!this.mcpPool) {
      return {
        id: 'external-mcps',
        name,
        status: 'warn',
        detail: `${enabledServerIds.length} 个外部 MCP 已启用但探活服务不可用`,
        hint: '在 Admin 控制台逐个点击「探活」验证连通性。',
      };
    }

    const results = await Promise.all(
      enabledServerIds.map(async (serverId) => {
        try {
          const probe = await this.mcpPool!.probeServer(serverId);
                  return { ...probe };
        } catch (error) {
          return {
            serverId,
            ok: false,
            toolCount: 0,
            latencyMs: 0,
            pid: null as number | null,
            transport: config.externalMcps[serverId]?.transport ?? 'stdio',
            error: redactText(error instanceof Error ? error.message : String(error)),
          };
        }
      }),
    );

    const failed = results.filter((r) => !r.ok);
    const detail = results
      .map((r) =>
        r.ok
          ? `${r.serverId}=ok(${r.toolCount} tools/${r.latencyMs}ms)`
          : `${r.serverId}=FAIL(${r.error ?? 'unknown'})`,
      )
      .join(' · ');

    if (failed.length === 0) {
      return { id: 'external-mcps', name, status: 'pass', detail };
    }
    if (failed.length < results.length) {
      return {
        id: 'external-mcps',
        name,
        status: 'warn',
        detail,
        hint: '部分外部 MCP 无法连接：核对 command/url、环境变量与网络代理。',
      };
    }
    return {
      id: 'external-mcps',
      name,
      status: 'fail',
      detail,
      hint: '所有已启用外部 MCP 均不可达：先在「暴露开关矩阵」中探活并修正配置。',
    };
  }

      /* ------------------------------------------------------------------------ */
      /* 7. Built-in FRP client                                                   */
      /* ------------------------------------------------------------------------ */

      private async checkFrpc(): Promise<DoctorCheck> {
        const name = '内置 FRPC 隧道';
        const resolved = resolveFrpcSettings(
          this.getConfig(),
          this.env,
          this.probe.findBinary ? { findBinary: this.probe.findBinary } : {},
        );

        if (!resolved.enabled) {
          return {
            id: 'frpc',
            name,
            status: 'pass',
            detail: '内置 FRPC 未启用（配置开关为关闭）',
            hint: '如需让 Hub 自行维护公网隧道，可在「内置 FRPC」页面打开开关。',
          };
        }

        const status = this.frpcSupervisor ? await this.frpcSupervisor.status() : undefined;
        const detail = [
          `${resolved.serverAddr || '(未配置服务器)'}:${resolved.serverPort}`,
          `${resolved.proxies.length} 个代理`,
          `状态 ${status?.state ?? '未知'}`,
        ].join(' · ');

        // A missing *bundled* binary is actionable: the console can download it.
        const bundledMissing = status !== undefined && status.binarySource === 'missing' && !status.bundledAvailable;
        if (bundledMissing) {
          return {
            id: 'frpc',
            name,
            status: 'warn',
            detail: `${detail} · 内置 ${status.bundledTarget} 版本缺失`,
            hint: `打开「内置 FRPC」页面点击「下载内置 frpc」即可自动安装（也可运行 npm run frpc:fetch）。下载目录：data/frpc-download/。`,
          };
        }

        if (resolved.problems.length > 0) {
          return {
            id: 'frpc',
            name,
            status: 'fail',
            detail: `${detail} · ${resolved.problems.join('；')}`,
            hint: '在「内置 FRPC」页面补齐 frpc 可执行文件与服务器地址（凭据只能来自 .env）。',
          };
        }

        if (!status) {
          return {
            id: 'frpc',
            name,
            status: 'warn',
            detail,
            hint: '体检进程未加载 FRPC supervisor，无法确认隧道是否在线。',
          };
        }

        if (status.state === 'running' && status.tunnel === 'connected') {
          const external = status.external.detected
            ? ` · 另有 ${status.external.processes.length} 个独立 frpc 进程在运行`
            : '';
          return {
            id: 'frpc',
            name,
            status: 'warn',
            detail: `${detail} · pid ${String(status.pid ?? '?')} · ${status.proxiesOnline} 个代理在线${external}`,
            hint: status.external.detected
              ? '独立 frpc 与内置 FRPC 可能争抢同一远程端口，请确认 VPS 侧实际生效的是哪一个。'
              : '本机隧道已登录成功；公网是否可达由 public-https 检查项确认。',
          };
        }

        if (status.state === 'running' && status.tunnel === 'conflict') {
          return {
            id: 'frpc',
            name,
            status: 'fail',
            detail: `${detail} · 远程端口已被其他 frpc 占用`,
            hint: '本机独立部署的 frpc 已占用同一 remotePort：停掉其中一个，或给内置 FRPC 换一个 remotePort。',
          };
        }

        if (status.state === 'running') {
          const external = status.external.detected
            ? ` · 另有 ${status.external.processes.length} 个独立 frpc 进程在运行`
            : '';
          const retrying = status.tunnel === 'retrying' || status.tunnel === 'partial';
          return {
            id: 'frpc',
            name,
            status: 'warn',
            detail: `${detail} · pid ${String(status.pid ?? '?')} · ${
              status.tunnel === 'partial' ? '部分代理注册失败' : '尚未登录成功'
            }${external}`,
            hint: retrying ? TUNNEL_RETRY_HINT : '进程刚启动，登录结果稍后会自动刷新。',
          };
        }

        return {
          id: 'frpc',
          name,
          status: 'fail',
          detail: `${detail}${status.lastError ? ` · ${status.lastError}` : ''}`,
          hint: '在「内置 FRPC」页面点击「启动」，或查看日志定位登录失败原因。',
        };
      }
}