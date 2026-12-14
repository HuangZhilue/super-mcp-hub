import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { REPO_ROOT, getEnv } from './env.js';
import { rootLogger } from './logger.js';

/* -------------------------------------------------------------------------- */
/* Schema                                                                     */
/* -------------------------------------------------------------------------- */

export const codingModeSchema = z.enum(['direct', 'handoff']);
export type CodingMode = z.infer<typeof codingModeSchema>;

export const exposeModeSchema = z.enum(['flat', 'meta']);
export type ExposeMode = z.infer<typeof exposeModeSchema>;

/** Annotations that may be manually overridden for third-party MCP tools. */
export const annotationOverrideSchema = z
  .object({
    readOnlyHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(),
    idempotentHint: z.boolean().optional(),
    openWorldHint: z.boolean().optional(),
  })
  .strict();
export type AnnotationOverride = z.infer<typeof annotationOverrideSchema>;

export const externalMcpSchema = z
  .object({
    id: z.string().min(1).optional(),
    transport: z.enum(['stdio', 'http']).default('stdio'),
    command: z.string().optional(),
    args: z.array(z.string()).default([]),
    env: z.record(z.string()).default({}),
    cwd: z.string().optional(),
    url: z.string().optional(),
    serverUrl: z.string().optional(),
    headers: z.record(z.string()).default({}),
    enabled: z.boolean().default(true),
    idleTimeoutMs: z.number().int().positive().max(24 * 60 * 60 * 1000).default(10 * 60 * 1000),
    annotationOverrides: z.record(annotationOverrideSchema).default({}),
  })
  .passthrough()
  .superRefine((value, ctx) => {
    if (value.transport === 'stdio' && !value.command) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['command'], message: 'stdio MCP requires "command"' });
    }
    if (value.transport === 'http' && !value.url && !value.serverUrl) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['url'],
        message: 'http MCP requires "url" or "serverUrl"',
      });
    }
  });
export type ExternalMcpConfig = z.infer<typeof externalMcpSchema>;

export const skillEntrySchema = z
  .object({
    id: z.string().min(1).optional(),
    path: z.string().min(1),
    enabled: z.boolean().default(true),
    description: z.string().optional(),
  })
  .passthrough();
export type SkillEntry = z.infer<typeof skillEntrySchema>;

export const profileSchema = z
  .object({
    label: z.string().default(''),
    codingMode: codingModeSchema.optional(),
    enabledBuiltinTools: z.array(z.string()).default([]),
    /** serverId -> "*" (all tools) | string[] (whitelist) */
    enabledMcpServers: z.record(z.union([z.literal('*'), z.array(z.string())])).default({}),
    enabledSkills: z.array(z.string()).default([]),
  })
  .passthrough();
export type ProfileConfig = z.infer<typeof profileSchema>;

export const customScanPathsSchema = z
  .object({
    scanDirs: z.array(z.string()).default([]),
    mcpConfigFiles: z.array(z.string()).default([]),
    skillDirs: z.array(z.string()).default([]),
  })
  .strict()
  .default({ scanDirs: [], mcpConfigFiles: [], skillDirs: [] });

/**
 * One `[[proxies]]` entry of the generated `frpc.toml`.
 *
 * `localPort` defaults to the Gateway port (resolved after parsing) because the
 * Hub's only legally mappable local surface is the public Gateway port — an
 * admin-port proxy would be rejected by `frpcSupervisor` before it is started.
 */
export const frpcProxySchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9_-]+$/, 'proxy name may contain only letters, digits, "_" and "-"'),
    type: z.enum(['tcp', 'udp', 'http', 'https', 'stcp', 'sudp']).default('tcp'),
    localIP: z.string().min(1).default('127.0.0.1'),
    localPort: z.number().int().min(1).max(65535).optional(),
    remotePort: z.number().int().min(1).max(65535).optional(),
    customDomains: z.array(z.string().min(1)).default([]),
    subdomain: z.string().min(1).optional(),
    secretKey: z.string().min(1).optional(),
    enabled: z.boolean().default(true),

    // --- http / https only (verified against frpc 0.61.1 in strict mode) ---
    /** Paths routed to this proxy, e.g. `["/"]`. */
    locations: z.array(z.string().min(1)).default([]),
    /** Rewrites the `Host` header forwarded to the local service. */
    hostHeaderRewrite: z.string().default(''),
    httpUser: z.string().default(''),
    /** Password is `.env`-only: this field is a *name* looked up in `.env`. */
    httpPasswordEnv: z.string().default(''),
    /** Extra request headers, e.g. `{ "X-From": "hub" }`. */
    requestHeaders: z.record(z.string()).default({}),
    /** Extra response headers. */
    responseHeaders: z.record(z.string()).default({}),

    // --- per-proxy transport ---
    bandwidthLimit: z.string().default(''),
    /** `client` or `server` (frpc validates the value itself). */
    bandwidthLimitMode: z.enum(['client', 'server']).optional(),
    useEncryption: z.boolean().default(false),
    useCompression: z.boolean().default(false),
    /** `v1`, `v2` or empty for disabled. */
    proxyProtocolVersion: z.enum(['', 'v1', 'v2']).default(''),
  })
  .strict();

export type FrpcProxyConfig = z.infer<typeof frpcProxySchema>;

/**
 * `auth` section. `token` never lives in the config file — only the *name* of
 * the `.env` variable that holds it, so a config file can be shared safely.
 */
export const frpcAuthSchema = z
  .object({
    method: z.enum(['token', 'oidc']).default('token'),
        /** `.env` variable name holding the token. */
        tokenEnv: z.string().default('FRPC_TOKEN'),
    oidc: z
      .object({
        clientID: z.string().default(''),
        /** `.env` variable name holding the client secret. */
            clientSecretEnv: z.string().default('FRPC_OIDC_CLIENT_SECRET'),
        audience: z.string().default(''),
        tokenEndpointURL: z.string().default(''),
      })
      .strict()
          .default({
            clientID: '',
            clientSecretEnv: 'FRPC_OIDC_CLIENT_SECRET',
            audience: '',
            tokenEndpointURL: '',
          }),
    /** `HeartBeats` / `NewWorkConns`. */
    additionalScopes: z.array(z.enum(['HeartBeats', 'NewWorkConns'])).default([]),
  })
  .strict();

export type FrpcAuthConfig = z.infer<typeof frpcAuthSchema>;

/** `transport` section (client ↔ server channel). */
export const frpcTransportSchema = z
  .object({
    /** `tcp` / `quic` / `kcp` / `websocket`. */
    protocol: z.enum(['tcp', 'quic', 'kcp', 'websocket']).default('tcp'),
    /**
     * Upstream proxy, e.g. `socks5://127.0.0.1:10808` (v2rayN default).
     * Supports `socks5://`, `http://`, `https://` and `user:pass@`.
     */
    proxyURL: z.string().default(''),
    tcpMux: z.boolean().default(true),
    /** Seconds; 0 lets frpc use its default. */
    heartbeatInterval: z.number().int().min(0).max(3600).default(0),
    heartbeatTimeout: z.number().int().min(0).max(3600).default(0),
    poolCount: z.number().int().min(0).max(100).default(0),
    dialServerTimeout: z.number().int().min(0).max(600).default(0),
  })
  .strict();

export type FrpcTransportConfig = z.infer<typeof frpcTransportSchema>;

/** `transport.tls` section. Certificate paths live here; cert *contents* do not. */
export const frpcTlsSchema = z
  .object({
    enable: z.boolean().default(true),
    /** Empty → `FRPC_TLS_ENABLE` from `.env` decides. */
    serverName: z.string().default(''),
    certFile: z.string().default(''),
    keyFile: z.string().default(''),
    trustedCaFile: z.string().default(''),
    disableCustomTLSFirstByte: z.boolean().default(false),
  })
  .strict();

export type FrpcTlsConfig = z.infer<typeof frpcTlsSchema>;

/** `log` section. */
export const frpcLogSchema = z
  .object({
    /** `console` keeps logs capturable by the Hub; a path writes to a file. */
    to: z.string().default('console'),
    level: z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),
    maxDays: z.number().int().min(0).max(365).default(3),
    disablePrintColor: z.boolean().default(false),
  })
  .strict();

export type FrpcLogConfig = z.infer<typeof frpcLogSchema>;

/** Built-in FRP client (frpc) settings — the on/off switch lives here. */
export const frpcConfigSchema = z
  .object({
    /** Master switch: when true the bundled frpc starts and stops with the Hub. */
    enabled: z.boolean().default(false),
    /** `frpc` executable. Empty → bundled build for this platform/arch. */
    binaryPath: z.string().default(''),
        /** FRP server host. Empty → `FRPC_SERVER_ADDR` from `.env`. */
        serverAddr: z.string().default(''),
    /** FRP server port. 0 → `FRPC_SERVER_PORT` from `.env` (default 7000). */
    serverPort: z.number().int().min(0).max(65535).default(0),
    /** `user` prefix for proxy names on the frps side. */
    user: z.string().default(''),
    /** Custom DNS server used to resolve `serverAddr`. */
    dnsServer: z.string().default(''),
    /** UDP packet size; 0 lets frpc use its default. */
    udpPacketSize: z.number().int().min(0).max(65535).default(0),
    /** Path of the generated `frpc.toml`; empty → `<DATA_DIR>/frpc/frpc.toml`. */
    configPath: z.string().default(''),
    /** Kill/restart the process automatically when it exits unexpectedly. */
    autoRestart: z.boolean().default(true),
    /** `frpc verify` treats unknown fields (e.g. `frpmgr` section) as errors. */
    strictConfig: z.boolean().default(false),
    auth: frpcAuthSchema.default({}),
    transport: frpcTransportSchema.default({}),
    tls: frpcTlsSchema.default({}),
    log: frpcLogSchema.default({}),
    proxies: z.array(frpcProxySchema).default([]),

        /**
         * Legacy field from the first FRPC release of the Hub (before `transport`
         * existed). Still accepted so an existing `hub.config.json` keeps loading;
         * it is folded into `transport.protocol` by `frpcConfigSchema` and dropped
         * on the next save.
         */
        transportProtocol: z.enum(['tcp', 'quic', 'kcp', 'websocket']).optional(),
  })
      .strict()
      .transform((value) => {
        // Migrate the legacy scalar into the structured block. An explicit
        // `transport.protocol` always wins, so a half-migrated file is unambiguous.
        const { transportProtocol, ...rest } = value;
        const alreadySet = transportProtocol === undefined || rest.transport.protocol !== 'tcp';
        return {
          ...rest,
          transport: alreadySet || transportProtocol === undefined
            ? rest.transport
            : { ...rest.transport, protocol: transportProtocol },
        };
      });

export type FrpcConfig = z.infer<typeof frpcConfigSchema>;

/**
 * Defaults for the built-in FRPC block.
 *
 * Ships the single proxy the Hub actually needs — Gateway port → VPS remote
 * port. `localPort` is intentionally left unset so the supervisor always binds
 * the live `GATEWAY_PORT` instead of a stale copy of it.
 */
export function createDefaultFrpcConfig(): FrpcConfig {
  return frpcConfigSchema.parse({
    proxies: [frpcProxySchema.parse({ name: 'super-mcp-hub', type: 'tcp', remotePort: 13333 })],
  });
}

export const hubConfigSchema = z
  .object({
    publicBaseUrl: z.string().url().optional(),
    exposeMode: exposeModeSchema.default('flat'),
    codingMode: codingModeSchema.default('direct'),
    readOnlyMode: z.boolean().default(false),
    requireIsolatedBranch: z.boolean().default(false),
    allowedWriteBranchPrefixes: z.array(z.string().min(1)).default(['wip/web-']),
    activeProfile: z.string().min(1).default('coding'),
    publicDiffReview: z.boolean().default(false),
    allowReviewActions: z.boolean().default(false),
    workspaceRoots: z.array(z.string()).default([]),
    protectedBranches: z.array(z.string()).default(['main', 'master']),
    blockedCommandPatterns: z.array(z.string()).default([]),
    customScanPaths: customScanPathsSchema,
    profiles: z.record(profileSchema).default({}),
    externalMcps: z.record(externalMcpSchema).default({}),
    skills: z.record(skillEntrySchema).default({}),
        frpc: frpcConfigSchema.default(createDefaultFrpcConfig()),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!(value.activeProfile in value.profiles)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['activeProfile'],
        message: `activeProfile "${value.activeProfile}" does not exist in profiles`,
      });
    }

        const seenProxyNames = new Set<string>();
        value.frpc.proxies.forEach((proxy, index) => {
          if (seenProxyNames.has(proxy.name)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['frpc', 'proxies', index, 'name'],
              message: `duplicate frpc proxy name "${proxy.name}"`,
            });
          }
          seenProxyNames.add(proxy.name);

          if ((proxy.type === 'tcp' || proxy.type === 'udp') && proxy.remotePort === undefined) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['frpc', 'proxies', index, 'remotePort'],
              message: `${proxy.type} proxy "${proxy.name}" requires remotePort`,
            });
          }
          if (proxy.type === 'stcp' || proxy.type === 'sudp') {
            if (!proxy.secretKey) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['frpc', 'proxies', index, 'secretKey'],
                message: `${proxy.type} proxy "${proxy.name}" requires secretKey`,
              });
            }
          }
          if (
            (proxy.type === 'http' || proxy.type === 'https') &&
            proxy.customDomains.length === 0 &&
            proxy.subdomain === undefined
          ) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['frpc', 'proxies', index, 'customDomains'],
              message: `${proxy.type} proxy "${proxy.name}" requires customDomains or subdomain`,
            });
          }
        });
  });

export type HubConfig = z.infer<typeof hubConfigSchema>;

export class ConfigValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[], configPath: string) {
    super(`Invalid hub config at ${configPath}:\n- ${issues.join('\n- ')}`);
    this.name = 'ConfigValidationError';
    this.issues = issues;
  }
}

/* -------------------------------------------------------------------------- */
/* Defaults                                                                   */
/* -------------------------------------------------------------------------- */

export const DEFAULT_BUILTIN_TOOL_IDS = [
  'workspace_list',
  'fs_list',
  'fs_read',
  'fs_batch_read',
  'fs_search',
  'fs_edit',
  'fs_write_new',
  'git_status',
  'git_diff',
  'git_log',
  'git_checkpoint',
  'git_commit',
  'git_rollback',
  'exec_start',
  'exec_poll',
  'exec_kill',
  'skill_list',
  'skill_read',
  'skill_read_asset',
] as const;

export const DEFAULT_BLOCKED_COMMAND_PATTERNS = [
  'rm\\s+-rf\\s+[\\/\\\\]',
  'format\\s+[a-z]:',
  'shutdown',
  'git\\s+push\\s+.*--force',
] as const;

/** Builds the default `hub.config.json` payload (SPEC §4). */
export function createDefaultConfig(overrides: Partial<HubConfig> = {}): HubConfig {
  const base: HubConfig = {
    exposeMode: 'flat',
    codingMode: 'direct',
    readOnlyMode: false,
    requireIsolatedBranch: false,
    allowedWriteBranchPrefixes: ['wip/web-'],
    activeProfile: 'coding',
    publicDiffReview: false,
    allowReviewActions: false,
    workspaceRoots: [],
    protectedBranches: ['main', 'master'],
    blockedCommandPatterns: [...DEFAULT_BLOCKED_COMMAND_PATTERNS],
    customScanPaths: { scanDirs: [], mcpConfigFiles: [], skillDirs: [] },
    profiles: {
      coding: {
        label: '代码开发与测试',
        codingMode: 'direct',
        enabledBuiltinTools: [...DEFAULT_BUILTIN_TOOL_IDS],
        enabledMcpServers: {},
        enabledSkills: [],
      },
    },
    externalMcps: {},
    skills: {},
        frpc: createDefaultFrpcConfig(),
  };

  return hubConfigSchema.parse({ ...base, ...overrides });
}

function readEnvPublicUrl(): string | undefined {
  try {
    return getEnv().hubPublicUrl;
  } catch {
    return undefined;
  }
}

/**
 * Seeds `publicBaseUrl` with the value already required by `.env` when the
 * caller did not supply one, so a freshly created config never has a stale
 * placeholder domain.
 */
function withPublicBaseUrl(config: HubConfig, fallback?: string): HubConfig {
  if (config.publicBaseUrl) return config;
  const seeded = fallback ?? readEnvPublicUrl();
  return seeded ? { ...config, publicBaseUrl: seeded } : config;
}

/* -------------------------------------------------------------------------- */
/* Store                                                                      */
/* -------------------------------------------------------------------------- */

export interface ConfigStoreOptions {
  configPath?: string;
  /** Skip creating the file on first read (tests that assert "not found"). */
  autoInit?: boolean;
  loggerSink?: (line: string, level: 'debug' | 'info' | 'warn' | 'error') => void;
}

function nowStamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export class ConfigStore {
  readonly configPath: string;
  private readonly autoInit: boolean;
  private readonly logger: ReturnType<typeof rootLogger.child>;
  private cached: HubConfig | undefined;
  private inflight: Promise<HubConfig> | undefined;

  constructor(options: ConfigStoreOptions = {}) {
    this.configPath = options.configPath ?? getEnv().configPath;
    this.autoInit = options.autoInit ?? true;
    this.logger = rootLogger.child('config');
  }

  /** Absolute path of the directory containing the config file. */
  get dir(): string {
    return path.dirname(this.configPath);
  }

  /** Reads and validates the config, initialising defaults when missing. */
  async load(): Promise<HubConfig> {
    if (this.cached) return this.cached;
    if (this.inflight) return this.inflight;

    this.inflight = (async () => {
      try {
        const config = await this.read();
        this.cached = config;
        return config;
      } finally {
        this.inflight = undefined;
      }
    })();

    return this.inflight;
  }

  /** Re-reads from disk, bypassing the cache. */
  async reload(): Promise<HubConfig> {
    this.cached = undefined;
    return this.load();
  }

  /** Synchronous read used by bootstrap paths that cannot await. */
  loadSync(): HubConfig {
    if (this.cached) return this.cached;
    const config = this.readSync();
    this.cached = config;
    return config;
  }

  get cachedConfig(): HubConfig | undefined {
    return this.cached;
  }

  /**
   * Atomically replaces the config: writes `<file>.tmp-<rand>` in the same
   * directory, then `fs.renameSync` (rename is atomic on NTFS within a volume),
   * so a crash can never leave a half-written hub.config.json behind.
   */
  async save(next: HubConfig): Promise<HubConfig> {
    const validated = hubConfigSchema.parse(next);
    await this.writeAtomic(validated);
    this.cached = validated;
    return validated;
  }

  /** Read-modify-write helper that serialises concurrent mutations. */
  async update(mutator: (current: HubConfig) => HubConfig | Promise<HubConfig>): Promise<HubConfig> {
    const current = await this.load();
    const draft = structuredClone(current);
    const next = await mutator(draft);
    return this.save(next);
  }

  /** Ensures the config file exists (creating defaults when absent). */
  async ensureInitialized(): Promise<{ created: boolean; config: HubConfig }> {
    if (this.exists()) {
      return { created: false, config: await this.load() };
    }
    const config = withPublicBaseUrl(createDefaultConfig());
    await this.writeAtomic(config);
    this.cached = config;
    this.logger.info('initialised default hub config', { configPath: this.configPath });
    return { created: true, config };
  }

  exists(): boolean {
    try {
      return fs.statSync(this.configPath).isFile();
    } catch {
      return false;
    }
  }

  /** Current file mtime, used by the admin API for change detection. */
  mtimeMs(): number | undefined {
    try {
      return fs.statSync(this.configPath).mtimeMs;
    } catch {
      return undefined;
    }
  }

  private read(): HubConfig {
    return this.readSync();
  }

  private readSync(): HubConfig {
    if (!this.exists()) {
      if (!this.autoInit) {
        throw new ConfigValidationError(['config file does not exist'], this.configPath);
      }
      const config = withPublicBaseUrl(createDefaultConfig());
      this.writeAtomicSync(config);
      this.logger.info('initialised default hub config', { configPath: this.configPath });
      return config;
    }

    const raw = fs.readFileSync(this.configPath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripBom(raw));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new ConfigValidationError([`file is not valid JSON: ${reason}`], this.configPath);
    }

    const result = hubConfigSchema.safeParse(parsed);
    if (!result.success) {
      const issues = result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
      throw new ConfigValidationError(issues, this.configPath);
    }
    return result.data;
  }

  private async writeAtomic(config: HubConfig): Promise<void> {
    this.writeAtomicSync(config);
  }

  private writeAtomicSync(config: HubConfig): void {
    fs.mkdirSync(this.dir, { recursive: true });

    const tmpPath = path.join(this.dir, `.${path.basename(this.configPath)}.${nowStamp()}.${crypto
      .randomBytes(4)
      .toString('hex')}.tmp`);
    const payload = `${JSON.stringify(config, null, 2)}\n`;

    let handle: number | undefined;
    try {
      handle = fs.openSync(tmpPath, 'w');
      fs.writeFileSync(handle, payload, 'utf8');
      // Flush to disk before rename so the swap is durable across power loss.
      fs.fsyncSync(handle);
    } finally {
      if (handle !== undefined) fs.closeSync(handle);
    }

    try {
      fs.renameSync(tmpPath, this.configPath);
    } catch (error) {
      fs.rmSync(tmpPath, { force: true });
      throw error;
    }
  }
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

let singleton: ConfigStore | undefined;

/** Process-wide config store bound to the configured `CONFIG_PATH`. */
export function getConfigStore(): ConfigStore {
  if (!singleton) singleton = new ConfigStore({ configPath: resolveConfigPath() });
  return singleton;
}

export function resetConfigStore(): void {
  singleton = undefined;
}

function resolveConfigPath(): string {
  try {
    return getEnv().configPath;
  } catch {
    return path.join(REPO_ROOT, 'config', 'hub.config.json');
  }
}

/** Resolves the effective coding mode for a profile, falling back to the root value. */
export function resolveCodingMode(config: HubConfig, profileName?: string): CodingMode {
  const name = profileName ?? config.activeProfile;
  return config.profiles[name]?.codingMode ?? config.codingMode;
}

/** Returns the profile named `profileName`, falling back to the active profile. */
export function resolveProfile(config: HubConfig, profileName?: string): ProfileConfig {
  const name = profileName ?? config.activeProfile;
  const profile = config.profiles[name];
  if (profile) return profile;
  const active = config.profiles[config.activeProfile];
  if (!active) throw new Error(`active profile "${config.activeProfile}" is missing from hub config`);
  return active;
}