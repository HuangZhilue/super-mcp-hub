import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/**
 * Repository root, resolved from the location of this module so that it works
 * both under `tsx src/...` and under `node dist/...`.
 */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export type HubLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface HubEnv {
  nodeEnv: 'development' | 'test' | 'production';
  /** Public HTTPS base URL that Gemini reaches (no trailing slash). */
  hubPublicUrl: string;
  /** Gateway port — the only port exposed through FRP / Nginx. */
  gatewayPort: number;
  /** Admin port — loopback only, never mapped publicly. */
  adminPort: number;
  oauthClientId?: string;
  oauthClientSecret?: string;
  hubMasterPassword?: string;
  oauthExtraRedirectPrefixes: string[];
  dataDir: string;
  configPath: string;
  dbPath: string;
  logLevel: HubLogLevel;
    /**
     * FRP client (`frpc`) settings. The built-in FRPC is opt-in through
     * `hub.config.json`; the connection secret only ever lives here in `.env` so
     * it can never be written to the config file or returned to the browser.
     */
    frpcBinary?: string;
    frpcServerAddr?: string;
    frpcServerPort?: number;
    frpcToken?: string;
    frpcOidcClientSecret?: string;
    frpcTlsEnable: boolean;
}

export class EnvValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid environment configuration:\n- ${issues.join('\n- ')}`);
    this.name = 'EnvValidationError';
    this.issues = issues;
  }
}

function emptyToUndefined(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function optionalString() {
  return z.preprocess(emptyToUndefined, z.string().optional());
}

function stringWithDefault(fallback: string) {
  return z.preprocess(emptyToUndefined, z.string().default(fallback));
}

function port(fallback: number) {
  return z.preprocess((value) => {
    const cleaned = emptyToUndefined(value);
    if (cleaned === undefined) return undefined;
    if (typeof cleaned === 'string') {
      if (!/^\d+$/.test(cleaned)) return cleaned;
      return Number(cleaned);
    }
    return cleaned;
  }, z.number().int().min(1).max(65535).default(fallback));
}

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on', 'y', 't']);

function boolWithDefault(fallback: boolean) {
  return z.preprocess((value) => {
    const cleaned = emptyToUndefined(value);
    if (cleaned === undefined) return undefined;
    if (typeof cleaned === 'boolean') return cleaned;
    if (typeof cleaned === 'number') return cleaned !== 0;
    if (typeof cleaned === 'string') {
      const normalized = cleaned.toLowerCase();
      if (TRUE_VALUES.has(normalized)) return true;
      if (['0', 'false', 'no', 'off', 'n', 'f'].includes(normalized)) return false;
    }
    return cleaned;
  }, z.boolean().default(fallback));
}

const rawEnvSchema = z
  .object({
    NODE_ENV: z.preprocess(emptyToUndefined, z.enum(['development', 'test', 'production']).default('development')),
    HUB_PUBLIC_URL: stringWithDefault('http://127.0.0.1:3333'),
    GATEWAY_PORT: port(3333),
    ADMIN_PORT: port(3334),
    OAUTH_CLIENT_ID: optionalString(),
    OAUTH_CLIENT_SECRET: optionalString(),
    HUB_MASTER_PASSWORD: optionalString(),
    OAUTH_EXTRA_REDIRECT_PREFIXES: stringWithDefault(''),
    DATA_DIR: stringWithDefault('./data'),
    CONFIG_PATH: stringWithDefault('./config/hub.config.json'),
    LOG_LEVEL: z.preprocess(emptyToUndefined, z.enum(['debug', 'info', 'warn', 'error']).default('info')),
        FRPC_BIN: optionalString(),
        FRPC_SERVER_ADDR: optionalString(),
        FRPC_SERVER_PORT: port(7000),
        FRPC_TOKEN: optionalString(),
        FRPC_OIDC_CLIENT_SECRET: optionalString(),
        FRPC_TLS_ENABLE: boolWithDefault(true),
  })
  .superRefine((raw, ctx) => {
    if (raw.GATEWAY_PORT === raw.ADMIN_PORT) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ADMIN_PORT'],
        message: 'ADMIN_PORT must differ from GATEWAY_PORT (the two ports are physically isolated)',
      });
    }

    if ((raw.OAUTH_CLIENT_ID === undefined) !== (raw.OAUTH_CLIENT_SECRET === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['OAUTH_CLIENT_ID'],
        message: 'OAUTH_CLIENT_ID and OAUTH_CLIENT_SECRET must be configured together',
      });
    }

    if (raw.HUB_MASTER_PASSWORD !== undefined && raw.HUB_MASTER_PASSWORD.length < 16) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['HUB_MASTER_PASSWORD'],
        message: 'HUB_MASTER_PASSWORD must be at least 16 characters long',
      });
    }
  });

function resolveFromRepo(target: string): string {
  return path.isAbsolute(target) ? path.normalize(target) : path.resolve(REPO_ROOT, target);
}

function normalizePublicUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new EnvValidationError(['HUB_PUBLIC_URL must be a valid absolute URL, e.g. https://mcp.example.com']);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new EnvValidationError(['HUB_PUBLIC_URL must use http or https']);
  }
  return trimmed;
}

function parsePrefixList(raw: string): string[] {
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/** Pure, side-effect free environment parser (used by tests and by `getEnv`). */
export function parseEnv(source: NodeJS.ProcessEnv = process.env): HubEnv {
  const result = rawEnvSchema.safeParse(source);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
    throw new EnvValidationError(issues);
  }

  const raw = result.data;
  const dataDir = resolveFromRepo(raw.DATA_DIR);

  return {
    nodeEnv: raw.NODE_ENV,
    hubPublicUrl: normalizePublicUrl(raw.HUB_PUBLIC_URL),
    gatewayPort: raw.GATEWAY_PORT,
    adminPort: raw.ADMIN_PORT,
    oauthClientId: raw.OAUTH_CLIENT_ID,
    oauthClientSecret: raw.OAUTH_CLIENT_SECRET,
    hubMasterPassword: raw.HUB_MASTER_PASSWORD,
    oauthExtraRedirectPrefixes: parsePrefixList(raw.OAUTH_EXTRA_REDIRECT_PREFIXES),
    dataDir,
    configPath: resolveFromRepo(raw.CONFIG_PATH),
    dbPath: path.join(dataDir, 'hub.sqlite'),
    logLevel: raw.LOG_LEVEL,
        frpcBinary: raw.FRPC_BIN ? resolveFromRepo(raw.FRPC_BIN) : undefined,
        frpcServerAddr: raw.FRPC_SERVER_ADDR,
        frpcServerPort: raw.FRPC_SERVER_PORT,
        frpcToken: raw.FRPC_TOKEN,
        frpcOidcClientSecret: raw.FRPC_OIDC_CLIENT_SECRET,
        frpcTlsEnable: raw.FRPC_TLS_ENABLE,
  };
}

/**
 * Minimal `.env` loader: never overrides an already-defined variable, which keeps
 * shell-provided secrets (and test overrides) authoritative.
 */
export function loadDotEnv(filePath: string = path.join(REPO_ROOT, '.env')): string[] {
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }

  const applied: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    const withoutExport = trimmed.startsWith('export ') ? trimmed.slice('export '.length).trim() : trimmed;
    const eq = withoutExport.indexOf('=');
    if (eq <= 0) continue;

    const key = withoutExport.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = withoutExport.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t').replace(/\\"/g, '"');
      }
    } else {
      const comment = value.indexOf(' #');
      if (comment >= 0) value = value.slice(0, comment).trim();
    }

    if (process.env[key] === undefined) {
      process.env[key] = value;
      applied.push(key);
    }
  }

  return applied;
}

let cachedEnv: HubEnv | undefined;

/** Lazily validated process-wide environment. */
export function getEnv(options?: { reload?: boolean; envFile?: string }): HubEnv {
  if (options?.reload) cachedEnv = undefined;
  if (cachedEnv) return cachedEnv;

  loadDotEnv(options?.envFile);
  cachedEnv = parseEnv(process.env);
  return cachedEnv;
}

/** Test helper: drop the cached environment. */
export function resetEnvCache(): void {
  cachedEnv = undefined;
}