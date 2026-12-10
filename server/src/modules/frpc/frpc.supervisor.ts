/**
 * Process supervisor for the built-in FRP client.
 *
 * Responsibilities:
 *   - decide whether `frpc` should run (config switch + validation problems);
 *   - regenerate `frpc.toml` when anything relevant changed;
 *   - spawn it as a child of the Hub so it starts and stops with the Hub;
 *   - tear it down with a full Windows process-tree kill (`taskkill /T /F`);
 *   - auto-restart with bounded exponential backoff on unexpected exits;
 *   - keep a bounded log ring buffer for the console;
 *   - warn when a *separately deployed* frpc is already running, which would
 *     make the FRP server reject the duplicate proxy name/port.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';

import type { HubConfig } from '../../core/config.store.js';
import type { HubEnv } from '../../core/env.js';
import { redactText, rootLogger, type Logger } from '../../core/logger.js';
import { createProcessReaper, killProcessTree } from '../../core/process.util.js';
import {
  bundledTargetDir,
  findBundledFrpc,
  findFrpcBinary,
  frpcSettingsFingerprint,
  generateFrpcToml,
  resolveFrpcSettings,
  writeFrpcToml,
  type FrpcSettings,
  type ResolvedFrpcAuth,
  type ResolvedFrpcLog,
  type ResolvedFrpcProxy,
  type ResolvedFrpcTls,
  type ResolvedFrpcTransport,
} from './frpc.config.js';

export const FRPC_LOG_BUFFER_LINES = 400;
export const FRPC_RESTART_BASE_DELAY_MS = 1_000;
export const FRPC_RESTART_MAX_DELAY_MS = 30_000;
/** Uptime after which the restart counter is considered healthy again. */
export const FRPC_RESTART_RESET_AFTER_MS = 60_000;
/** How long a freshly spawned child must survive to count as "running". */
export const SPAWN_STABILITY_MS = 400;
/** Hard ceiling on waiting for the `spawn` event. */
export const SPAWN_BOOT_TIMEOUT_MS = 5_000;

export type FrpcState = 'disabled' | 'stopped' | 'starting' | 'running' | 'error';

/**
 * Tunnel health derived from the child's own log output.
 *
 * A live `frpc` process proves nothing: with `loginFailExit=false` it happily
 * retries forever against an unreachable VPS, and it stays alive while a proxy
 * fails to register. The console must never show a green tunnel in those cases,
 * so we read the login / proxy lines frpc already emits.
 */
export type FrpcTunnelState =
  | 'unknown'
  /** Logged in and every proxy registered. */
  | 'connected'
  /** Logged in, but at least one proxy did not come up (e.g. port taken). */
  | 'partial'
  /** Cannot reach / authenticate against the FRP server. */
  | 'retrying'
  /** Another frpc already holds the remote port — the usual double-tunnel case. */
  | 'conflict';

const TUNNEL_LOGIN_OK_PATTERN = /login to server success/i;
const TUNNEL_PROXY_OK_PATTERN = /start proxy success/i;
const TUNNEL_CONFLICT_PATTERN = /port already used|remote port .*already used|port .*is already used/i;
const TUNNEL_FAIL_PATTERN =
  /connect to server error|login to the server failed|authorization failed|token in login doesn't match|start error/i;

export interface FrpcLogLine {
  ts: number;
  stream: 'stdout' | 'stderr' | 'hub';
  text: string;
}

export interface FrpcExternalProcess {
  pid: number;
  name: string;
}

export interface FrpcStatus {
  /** Config switch (persisted in hub.config.json). */
  enabled: boolean;
  state: FrpcState;
  /** Whether the FRP server login actually succeeded (derived from frpc logs). */
  tunnel: FrpcTunnelState;
  /** Number of `start proxy success` lines seen for the current child. */
  proxiesOnline: number;
  pid: number | null;
  startedAt: number | null;
  uptimeMs: number | null;
  restarts: number;
  lastExitCode: number | null;
  lastError: string | null;
  nextRestartAt: number | null;
  binaryPath: string;
  binarySource: FrpcSettings['binarySource'];
    /** `<platform>-<arch>` of the bundled build that would serve this host. */
    bundledTarget: string;
    /** Whether a bundled `frpc` exists for this host's platform/arch. */
    bundledAvailable: boolean;
  binaryVersion: string | null;
  serverAddr: string;
  serverPort: number;
  configPath: string;
  transportProtocol: FrpcSettings['transportProtocol'];
  tlsEnable: boolean;
  strictConfig: boolean;
  autoRestart: boolean;
  tokenConfigured: boolean;
  /** Whether `.env` provides the OIDC client secret. */
  authOidcSecretConfigured: boolean;
  /** Active auth method, so the console can show the right section. */
  authMethod: 'token' | 'oidc';
    /** Full auth block, secrets stripped (names only). */
    auth: Omit<ResolvedFrpcAuth, 'token' | 'oidc'> & { oidc: Omit<ResolvedFrpcAuth['oidc'], 'clientSecret'> };
    /** Resolved `transport` block. */
    transport: ResolvedFrpcTransport;
    /** Resolved `tls` block. */
    tls: ResolvedFrpcTls;
    /** Resolved `log` block. */
    log: ResolvedFrpcLog;
    /** `user` prefix sent to frps. */
    user: string;
    dnsServer: string;
    udpPacketSize: number;
  /** Resolved `transport.proxyURL` (may be empty). */
  proxyURL: string;
  /** Names (never values) of `.env` variables holding proxy http passwords. */
  proxyHttpPasswordEnvs: Record<string, string>;
  proxies: ResolvedFrpcProxy[];
  problems: string[];
  warnings: string[];
  /** Separately deployed frpc processes that could fight over the same tunnel. */
  external: {
    detected: boolean;
    processes: FrpcExternalProcess[];
    note: string | null;
  };
}

export interface FrpcVerifyResult {
  ok: boolean;
  output: string;
  checkedAt: number;
}

export interface FrpcSupervisorOptions {
  env: HubEnv;
  getConfig: () => HubConfig;
  logger?: Logger;
  now?: () => number;
  /** Host platform/arch override (tests simulate another OS). */
  platform?: NodeJS.Platform;
  arch?: string;
  /** Injection points used by tests to avoid touching a real frpc binary. */
  spawnProcess?: typeof spawn;
  killTree?: typeof killProcessTree;
  findBinary?: typeof findFrpcBinary;
  runCommand?: (command: string, args: string[], timeoutMs: number) => Promise<{ code: number; output: string }>;
  listExternalProcesses?: () => Promise<FrpcExternalProcess[]>;
  /** Delays are multiplied by this to keep tests fast. */
  restartDelayScale?: number;
}

function defaultRunCommand(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        const output = `${String(stdout ?? '')}${String(stderr ?? '')}`.trim();
        if (error) {
          const code = typeof error.code === 'number' ? error.code : 1;
          resolve({ code, output: output || error.message });
          return;
        }
        resolve({ code: 0, output });
      },
    );
  });
}

function defaultListExternalProcesses(): Promise<FrpcExternalProcess[]> {
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      execFile(
        'tasklist',
        ['/FI', 'IMAGENAME eq frpc.exe', '/FO', 'CSV', '/NH'],
        { windowsHide: true, timeout: 5_000, maxBuffer: 256 * 1024 },
        (_error, stdout) => {
          const found: FrpcExternalProcess[] = [];
          for (const line of String(stdout ?? '').split(/\r?\n/)) {
            const match = /^"([^"]+)","(\d+)"/.exec(line.trim());
            if (match?.[1] && match[2]) found.push({ name: match[1], pid: Number(match[2]) });
          }
          resolve(found);
        },
      );
    });
  }

  return new Promise((resolve) => {
    execFile('pgrep', ['-x', 'frpc'], { timeout: 5_000 }, (_error, stdout) => {
      const pids = String(stdout ?? '')
        .split(/\s+/)
        .filter((item) => /^\d+$/.test(item))
        .map((item) => ({ name: 'frpc', pid: Number(item) }));
      resolve(pids);
    });
  });
}

export class FrpcSupervisor {
  private readonly env: HubEnv;
  private readonly getConfig: () => HubConfig;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly spawnProcess: typeof spawn;
  private readonly killTree: typeof killProcessTree;
  private readonly findBinary: typeof findFrpcBinary;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly runCommand: NonNullable<FrpcSupervisorOptions['runCommand']>;
  private readonly listExternalProcesses: NonNullable<FrpcSupervisorOptions['listExternalProcesses']>;
  private readonly restartDelayScale: number;
  private readonly reaper = createProcessReaper();

  private child: ChildProcess | undefined;
  private state: FrpcState = 'stopped';
  private startedAt: number | null = null;
  private restarts = 0;
  private consecutiveRestarts = 0;
  private lastExitCode: number | null = null;
  private lastError: string | null = null;
  private restartTimer: NodeJS.Timeout | undefined;
  private nextRestartAt: number | null = null;
  private intentionalStop = false;
  private appliedFingerprint: string | null = null;
  private binaryVersion: string | null = null;
  private settings: FrpcSettings | undefined;
  private readonly logs: FrpcLogLine[] = [];
    private tunnel: FrpcTunnelState = 'unknown';
    private loggedIn = false;
    private proxiesOnline = 0;
    private proxiesFailed = 0;
    private readonly disposeReaper: () => void;
  private startPromise: Promise<{ ok: boolean; message: string }> | undefined;

  constructor(options: FrpcSupervisorOptions) {
    this.env = options.env;
    this.getConfig = options.getConfig;
    this.logger = options.logger ?? rootLogger.child('frpc');
    this.now = options.now ?? (() => Date.now());
    this.spawnProcess = options.spawnProcess ?? spawn;
    this.killTree = options.killTree ?? killProcessTree;
    this.findBinary = options.findBinary ?? findFrpcBinary;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.runCommand = options.runCommand ?? defaultRunCommand;
    this.listExternalProcesses = options.listExternalProcesses ?? defaultListExternalProcesses;
    this.restartDelayScale = options.restartDelayScale ?? 1;

      // A crashed Hub must never leave an orphan frpc behind: the shared reaper
      // installs a synchronous `taskkill /T /F` exit hook for every tracked pid.
    this.disposeReaper = () => this.reaper.dispose();
  }

  /* ---------------------------------------------------------------------- */
  /* Config                                                                 */
  /* ---------------------------------------------------------------------- */

  private resolve(): FrpcSettings {
      return resolveFrpcSettings(this.getConfig(), this.env, {
        findBinary: this.findBinary,
        ...(this.platform !== undefined ? { platform: this.platform } : {}),
        ...(this.arch !== undefined ? { arch: this.arch } : {}),
      });
  }

  getSettings(): FrpcSettings {
    return this.resolve();
  }

  getLogs(limit = FRPC_LOG_BUFFER_LINES): FrpcLogLine[] {
    const count = Math.min(Math.max(1, limit), FRPC_LOG_BUFFER_LINES);
    return this.logs.slice(-count);
  }

  clearLogs(): void {
    this.logs.length = 0;
  }

  private record(stream: FrpcLogLine['stream'], text: string): void {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trimEnd();
      if (trimmed === '') continue;
      this.logs.push({ ts: this.now(), stream, text: redactText(trimmed) });
        if (stream !== 'hub') this.trackTunnel(trimmed);
    }
    const overflow = this.logs.length - FRPC_LOG_BUFFER_LINES;
    if (overflow > 0) this.logs.splice(0, overflow);
  }

    /** Keeps the tunnel verdict in sync with frpc's own log output. */
    private trackTunnel(line: string): void {
      if (TUNNEL_LOGIN_OK_PATTERN.test(line)) {
        this.loggedIn = true;
        this.proxiesFailed = 0;
      } else if (TUNNEL_PROXY_OK_PATTERN.test(line)) {
        this.proxiesOnline += 1;
      } else if (TUNNEL_CONFLICT_PATTERN.test(line)) {
        // "port already used" means an *other* client owns that remote port —
        // almost always the separately deployed frpc on this same machine.
        this.tunnel = 'conflict';
        this.proxiesOnline = 0;
        this.proxiesFailed += 1;
        return;
      } else if (TUNNEL_FAIL_PATTERN.test(line)) {
        if (/start error/i.test(line)) {
          this.proxiesFailed += 1;
        } else {
          this.loggedIn = false;
          this.proxiesOnline = 0;
          this.proxiesFailed = 0;
        }
      } else {
        return;
      }

      if (this.tunnel === 'conflict') {
        // Stay in conflict until a proxy actually succeeds.
        if (this.proxiesOnline > 0) this.tunnel = 'connected';
        return;
      }
      if (!this.loggedIn) {
        this.tunnel = 'retrying';
        return;
      }
      this.tunnel = this.proxiesFailed > 0 ? 'partial' : this.proxiesOnline > 0 ? 'connected' : 'unknown';
    }

    /** Resets all log-derived tunnel bookkeeping (new child / stopped). */
    private resetTunnel(): void {
      this.tunnel = 'unknown';
      this.loggedIn = false;
      this.proxiesOnline = 0;
      this.proxiesFailed = 0;
    }

  /* ---------------------------------------------------------------------- */
  /* Status                                                                 */
  /* ---------------------------------------------------------------------- */

  async status(): Promise<FrpcStatus> {
    const settings = this.resolve();
    this.settings = settings;
    const external = await this.detectExternal();
      const running = this.isRunning();

    return {
      enabled: settings.enabled,
      state: settings.enabled ? (running ? 'running' : this.state) : 'disabled',
          tunnel: running ? this.tunnel : 'unknown',
          proxiesOnline: running ? this.proxiesOnline : 0,
      pid: running ? (this.child?.pid ?? null) : null,
      startedAt: running ? this.startedAt : null,
      uptimeMs: running && this.startedAt !== null ? Math.max(0, this.now() - this.startedAt) : null,
      restarts: this.restarts,
      lastExitCode: this.lastExitCode,
      lastError: this.lastError,
      nextRestartAt: this.nextRestartAt,
      binaryPath: settings.binaryPath,
      binarySource: settings.binarySource,
            bundledTarget: bundledTargetDir(this.platform, this.arch),
            bundledAvailable: findBundledFrpc({ platform: this.platform, arch: this.arch }) !== undefined,
      binaryVersion: this.binaryVersion,
      serverAddr: settings.serverAddr,
      serverPort: settings.serverPort,
            user: settings.user,
            dnsServer: settings.dnsServer,
            udpPacketSize: settings.udpPacketSize,
      configPath: settings.configPath,
      transportProtocol: settings.transportProtocol,
      tlsEnable: settings.tlsEnable,
      strictConfig: settings.strictConfig,
      autoRestart: settings.autoRestart,
      tokenConfigured: settings.tokenConfigured,
      authOidcSecretConfigured: settings.auth.oidc.clientSecretConfigured,
      authMethod: settings.auth.method,
            // Secrets are never returned — only whether they resolved.
            auth: {
              method: settings.auth.method,
              tokenEnv: settings.auth.tokenEnv,
              tokenConfigured: settings.auth.tokenConfigured,
              additionalScopes: settings.auth.additionalScopes,
              oidc: {
                clientID: settings.auth.oidc.clientID,
                clientSecretEnv: settings.auth.oidc.clientSecretEnv,
                clientSecretConfigured: settings.auth.oidc.clientSecretConfigured,
                audience: settings.auth.oidc.audience,
                tokenEndpointURL: settings.auth.oidc.tokenEndpointURL,
              },
            },
            transport: settings.transport,
            tls: settings.tls,
            log: settings.log,
      proxyURL: settings.transport.proxyURL,
      proxyHttpPasswordEnvs: Object.fromEntries(
        settings.proxies
          .filter((proxy) => proxy.httpPasswordEnv !== '')
          .map((proxy) => [proxy.name, proxy.httpPasswordEnv]),
      ),
      proxies: settings.proxies,
      problems: settings.problems,
      warnings: settings.warnings,
      external,
    };
  }

  private async detectExternal(): Promise<FrpcStatus['external']> {
    let processes: FrpcExternalProcess[] = [];
    try {
      processes = await this.listExternalProcesses();
    } catch {
      processes = [];
    }
    // Never report our own child as "external".
    const ownPid = this.child?.pid;
    const others = processes.filter((item) => item.pid !== ownPid);

    // The external frpc already claims the same remote port / proxy name, so the
    // FRP server will reject whichever client connects second.
    const conflicts = others.length > 0 && this.settings !== undefined && this.settings.enabled;
    return {
      detected: others.length > 0,
      processes: others,
      note: conflicts
        ? '检测到独立部署的 frpc 正在运行。FRP 服务器通常只允许同一代理名/远程端口注册一次，请先停掉其中一个，否则内置 frpc 会登录成功但代理注册失败。'
        : others.length > 0
          ? '检测到独立部署的 frpc 正在运行（内置 frpc 当前未启用，两者不冲突）。'
          : null,
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Lifecycle                                                              */
  /* ---------------------------------------------------------------------- */

  /**
   * Brings the child in line with the persisted config.
   *
   * Called at boot and after every config write, so the switch is the only
   * thing a user has to reason about.
   */
  async applyConfig(): Promise<{ ok: boolean; message: string }> {
    const settings = this.resolve();
    this.settings = settings;

    if (!settings.enabled) {
      await this.stop('disabled by config');
      this.appliedFingerprint = null;
      return { ok: true, message: '内置 FRPC 已关闭' };
    }

    if (settings.problems.length > 0) {
      await this.stop(settings.problems[0] ?? 'invalid frpc configuration');
      this.lastError = settings.problems.join('；');
      this.appliedFingerprint = null;
      return { ok: false, message: `FRPC 配置不完整：${this.lastError}` };
    }

    const fingerprint = frpcSettingsFingerprint(settings);
    const running = this.isRunning();

    if (running && fingerprint === this.appliedFingerprint) {
      return { ok: true, message: '内置 FRPC 已在运行，配置未变化' };
    }
    if (running) {
      this.logger.info('frpc config changed, restarting child', { configPath: settings.configPath });
      await this.stop('config changed');
    }

    return this.start();
  }

  /** Starts the child process. Idempotent: concurrent calls share one attempt. */
  async start(): Promise<{ ok: boolean; message: string }> {
    if (this.isRunning()) return { ok: true, message: '内置 FRPC 已在运行' };
    if (this.startPromise) return this.startPromise;

    this.startPromise = this.startInternal().finally(() => {
      this.startPromise = undefined;
    });
    return this.startPromise;
  }

  private async startInternal(): Promise<{ ok: boolean; message: string }> {
    const settings = this.resolve();
    this.settings = settings;

    if (settings.problems.length > 0) {
      this.state = 'error';
      this.lastError = settings.problems.join('；');
      this.record('hub', `拒绝启动 frpc：${this.lastError}`);
      return { ok: false, message: this.lastError };
    }

    this.intentionalStop = false;
    this.clearRestartTimer();
    this.state = 'starting';
    this.lastError = null;
        this.resetTunnel();

    // 1. Render + persist the config the child will read.
    try {
      writeFrpcToml(settings.configPath, generateFrpcToml(settings));
      this.record('hub', `已生成 frpc 配置：${settings.configPath}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.state = 'error';
      this.lastError = `写入 frpc 配置失败：${message}`;
      this.logger.error('failed to write frpc config', { error });
      return { ok: false, message: this.lastError };
    }

    // 2. Validate it with the real binary so a typo never reaches the wire.
    const verify = await this.verify(settings);
    if (!verify.ok) {
      this.state = 'error';
      this.lastError = `frpc 配置校验失败：${verify.output.split(/\r?\n/)[0] ?? 'unknown'}`;
      this.record('hub', this.lastError);
      return { ok: false, message: this.lastError };
    }

    // 3. Spawn.
    let child: ChildProcess;
    try {
      child = this.spawnProcess(settings.binaryPath, ['-c', settings.configPath], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.state = 'error';
      this.lastError = `启动 frpc 失败：${message}`;
      this.record('hub', this.lastError);
      return { ok: false, message: this.lastError };
    }

    this.child = child;
    if (child.pid) this.reaper.track(child.pid);
    this.startedAt = this.now();

    child.stdout?.on('data', (chunk: Buffer) => this.record('stdout', chunk.toString('utf8')));
    child.stderr?.on('data', (chunk: Buffer) => this.record('stderr', chunk.toString('utf8')));

    child.on('error', (error) => {
      this.lastError = redactText(error.message);
      this.record('hub', `frpc 进程错误：${this.lastError}`);
    });

        // Registered *before* awaiting the start window: if the child dies after the
        // promise resolved but before `start()` returns, nothing else would observe
        // it and the console would keep showing a green "running" forever.
        child.on('exit', (code, signal) => this.onChildExit(code, signal));

    // Resolve once the child is actually alive, or fail fast on an early exit.
        // A short stability window catches "spawned then died" (bad token, TLS
        // mismatch) so the console never reports a green start for a dead tunnel.
    const outcome = await new Promise<{ ok: boolean; message: string }>((resolve) => {
          let spawned = false;
          let settled = false;
          let stabilityTimer: NodeJS.Timeout | undefined;

          const finish = (result: { ok: boolean; message: string }): void => {
            if (settled) return;
            settled = true;
        clearTimeout(timer);
            if (stabilityTimer) clearTimeout(stabilityTimer);
            child.removeListener('exit', onBootExit);
        child.removeListener('spawn', onSpawn);
            resolve(result);
      };

      const onSpawn = (): void => {
            spawned = true;
            stabilityTimer = setTimeout(() => {
              this.state = 'running';
              this.appliedFingerprint = frpcSettingsFingerprint(settings);
              this.record('hub', `frpc 已启动 (pid ${String(child.pid ?? '?')})`);
              this.logger.info('frpc started', { pid: child.pid, configPath: settings.configPath });
              finish({ ok: true, message: '内置 FRPC 已启动' });
            }, SPAWN_STABILITY_MS);
            stabilityTimer.unref?.();
      };

          const onBootExit = (code: number | null): void => {
            const wasSpawned = spawned;
        this.state = 'error';
        this.lastExitCode = code;
            this.lastError = wasSpawned
              ? `frpc 启动后立即退出（code ${String(code)}），详见日志`
              : `frpc 无法启动（code ${String(code)}）`;
        this.record('hub', this.lastError);
            finish({ ok: false, message: this.lastError });
      };

      const timer = setTimeout(() => {
            if (spawned) return;
            // No 'spawn' event but the child is alive → accept it.
            this.state = 'running';
            this.appliedFingerprint = frpcSettingsFingerprint(settings);
            finish({ ok: true, message: '内置 FRPC 已启动' });
          }, SPAWN_BOOT_TIMEOUT_MS);
      timer.unref?.();

      child.once('spawn', onSpawn);
          child.once('exit', onBootExit);
    });

    return outcome;
  }

  private onChildExit(code: number | null, signal: NodeJS.Signals | null): void {
    const pid = this.child?.pid;
      const uptime = this.startedAt !== null ? this.now() - this.startedAt : 0;
    if (pid) this.reaper.untrack(pid);
    this.child = undefined;
    this.lastExitCode = code;
    this.startedAt = null;
    this.appliedFingerprint = null;
      this.resetTunnel();

    const reason = `frpc 已退出（code ${code === null ? 'null' : String(code)}${
      signal ? `, signal ${signal}` : ''
    }）`;
    this.record('hub', reason);

    if (this.intentionalStop) {
      this.state = 'stopped';
      return;
    }

    this.state = 'error';
    this.lastError = reason;
    this.logger.warn('frpc exited unexpectedly', { code, signal });

    const settings = this.settings ?? this.resolve();
    if (!settings.enabled || !settings.autoRestart) return;

    if (uptime > FRPC_RESTART_RESET_AFTER_MS) this.consecutiveRestarts = 0;

    const delay = Math.min(
      FRPC_RESTART_BASE_DELAY_MS * 2 ** this.consecutiveRestarts,
      FRPC_RESTART_MAX_DELAY_MS,
    ) * this.restartDelayScale;
    this.consecutiveRestarts += 1;
    this.nextRestartAt = this.now() + delay;
    this.record('hub', `${Math.round(delay)}ms 后自动重启内置 frpc`);

    this.clearRestartTimer();
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      this.nextRestartAt = null;
      this.restarts += 1;
      void this.start().then((result) => {
        if (!result.ok) this.logger.warn('frpc auto-restart failed', { message: result.message });
      });
    }, delay);
    this.restartTimer.unref?.();
  }

  /** Stops the child, killing the whole process tree on Windows. */
  async stop(reason = 'stopped by operator'): Promise<{ ok: boolean; message: string }> {
    this.intentionalStop = true;
    this.clearRestartTimer();
    this.nextRestartAt = null;

    const child = this.child;
    if (!child?.pid) {
      this.child = undefined;
      if (this.state !== 'error') this.state = 'stopped';
      this.startedAt = null;
      return { ok: true, message: '内置 FRPC 未在运行' };
    }

    const pid = child.pid;
    this.record('hub', `正在停止 frpc (pid ${pid})：${reason}`);
    const result = await this.killTree(pid);
    this.reaper.untrack(pid);
    this.child = undefined;
    this.startedAt = null;
    this.appliedFingerprint = null;
    this.state = 'stopped';
        this.resetTunnel();

    if (!result.ok) {
      this.lastError = `停止 frpc 失败：${result.detail ?? 'unknown'}`;
      this.record('hub', this.lastError);
      this.logger.warn('frpc stop failed', { pid, detail: result.detail });
      return { ok: false, message: this.lastError };
    }

    this.record('hub', 'frpc 已停止');
    this.logger.info('frpc stopped', { pid, reason });
    return { ok: true, message: '内置 FRPC 已停止' };
  }

  /** Restarts unconditionally (used by the console's "重启" button). */
  async restart(): Promise<{ ok: boolean; message: string }> {
    await this.stop('restart requested');
    return this.start();
  }

  /* ---------------------------------------------------------------------- */
  /* Validation                                                             */
  /* ---------------------------------------------------------------------- */

  /**
   * Runs `frpc verify` against the *generated* config.
   *
   * `--strict-config=false` is required for configs carrying tool-specific
   * sections (e.g. the `[frpmgr]` block written by frpmgr), which `frpc` would
   * otherwise reject as an unknown field.
   */
  async verify(settings?: FrpcSettings): Promise<FrpcVerifyResult> {
    const resolved = settings ?? this.resolve();
    this.settings = resolved;
    const checkedAt = this.now();

    if (!resolved.binaryPath) {
      return { ok: false, output: '未找到 frpc 可执行文件', checkedAt };
    }

    // Verify what we are about to run, so write it first when it differs.
    try {
      writeFrpcToml(resolved.configPath, generateFrpcToml(resolved));
    } catch (error) {
      return {
        ok: false,
        output: `写入 frpc 配置失败：${error instanceof Error ? error.message : String(error)}`,
        checkedAt,
      };
    }

    const args = ['verify', '-c', resolved.configPath];
    if (!resolved.strictConfig) args.push('--strict-config=false');

    const [versionResult, verifyResult] = await Promise.all([
      this.runCommand(resolved.binaryPath, ['-v'], 5_000),
      this.runCommand(resolved.binaryPath, args, 10_000),
    ]);
    if (versionResult.code === 0) {
      const match = /(\d+\.\d+\.\d+)/.exec(versionResult.output);
      this.binaryVersion = match?.[1] ?? versionResult.output.split(/\r?\n/)[0]?.trim() ?? null;
    }

    const ok = verifyResult.code === 0;
    if (!ok) this.record('hub', `frpc verify 失败：${verifyResult.output}`);
    return { ok, output: verifyResult.output, checkedAt };
  }

  /* ---------------------------------------------------------------------- */
  /* Helpers                                                                */
  /* ---------------------------------------------------------------------- */

  /**
     * Alive means "we hold a child and have not seen its exit event" — the event is
     * authoritative, and `isProcessAlive` alone would mis-report when a pid is
     * recycled or (in tests) when the child is a stub.
     */
    private isRunning(): boolean {
    const pid = this.child?.pid;
      if (pid === undefined) return false;
      return this.state === 'running' || this.state === 'starting';
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
  }

  /** Final teardown used by `startHub().stop()` and by tests. */
  async dispose(): Promise<void> {
    await this.stop('hub shutting down');
    this.clearRestartTimer();
      this.disposeReaper();
  }
}