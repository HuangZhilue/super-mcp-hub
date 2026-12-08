/**
 * Structured, redaction-first logger.
 *
 * Every log line passes through `redact()`, which recursively walks objects/arrays
 * and replaces values whose *key* matches a secret-ish pattern. Bearer tokens,
 * inline `token=...` pairs, connection-string passwords and Google API keys found
 * in *free text* are masked as well, so a careless `logger.info(req.headers)` can
 * never leak a credential.
 */

const SECRET_KEY_PATTERN = /secret|password|passwd|token|authorization|auth|apikey|api_key|credential|cookie|session/i;
const REDACTED = '[REDACTED]';
const MAX_DEPTH = 8;
const MAX_STRING = 8_192;

/** Free-text patterns that must never survive into a log line. */
const TEXT_RULES: Array<{ pattern: RegExp; replace: (match: string, ...groups: string[]) => string }> = [
  { pattern: /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, replace: (_m, p1) => `${p1} ${REDACTED}` },
  { pattern: /\b(Basic)\s+[A-Za-z0-9+/=]{8,}/gi, replace: (_m, p1) => `${p1} ${REDACTED}` },
  { pattern: /\b(client_secret|refresh_token|access_token|id_token|api[_-]?key|apikey|password)\b(\s*[=:]\s*)("?)([^\s"&,;]{3,})\3/gi,
    replace: (_m, p1, p2, quote) => `${p1}${p2}${quote}${REDACTED}${quote}` },
  { pattern: /\bAIza[0-9A-Za-z_-]{20,}/g, replace: () => `AIza${REDACTED}` },
  { pattern: /\b(sk|ghp|gho|ghs|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{16,}/g, replace: () => REDACTED },
  { pattern: /\bsmh_(?:at|rt)_[A-Za-z0-9_-]{16,}/g, replace: () => REDACTED },
  { pattern: /(:\/\/[^:/@\s]+):([^@\s]+)@/g, replace: (_m, p1) => `${p1}:${REDACTED}@` },
];

export function redactText(value: string): string {
  let output = value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…[truncated]` : value;
  for (const rule of TEXT_RULES) {
    output = output.replace(rule.pattern, rule.replace as (substring: string, ...args: unknown[]) => string);
  }
  return output;
}

/**
 * Recursively redacts any value. Never throws: circular structures, Errors, Maps
 * and Buffers are all handled.
 */
export function redact(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;

  if (typeof value === 'string') return redactText(value);
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return value;
  if (typeof value === 'function') return '[Function]';
  if (typeof value === 'symbol') return value.toString();

  if (depth >= MAX_DEPTH) return '[MaxDepth]';

  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactText(value.message),
      ...(value.stack ? { stack: redactText(value.stack) } : {}),
      ...('cause' in value && value.cause !== undefined ? { cause: redact(value.cause, depth + 1, seen) } : {}),
    };
  }
  if (Buffer.isBuffer(value)) return `[Buffer ${value.byteLength} bytes]`;
  if (value instanceof Uint8Array) return `[Uint8Array ${value.byteLength} bytes]`;

  if (typeof value === 'object') {
    const obj = value as object;
    if (seen.has(obj)) return '[Circular]';
    seen.add(obj);

    try {
      if (Array.isArray(value)) {
        return value.map((item) => redact(item, depth + 1, seen));
      }
      if (value instanceof Map) {
        const out: Record<string, unknown> = {};
        for (const [key, item] of value.entries()) {
          const keyText = String(key);
          out[keyText] = SECRET_KEY_PATTERN.test(keyText) ? REDACTED : redact(item, depth + 1, seen);
        }
        return out;
      }
      if (value instanceof Set) {
        return [...value].map((item) => redact(item, depth + 1, seen));
      }

      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        out[key] = SECRET_KEY_PATTERN.test(key) ? REDACTED : redact(item, depth + 1, seen);
      }
      return out;
    } finally {
      seen.delete(obj);
    }
  }

  return String(value);
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LogRecord {
  time: string;
  level: LogLevel;
  scope: string;
  msg: string;
  [key: string]: unknown;
}

export interface LoggerOptions {
  level?: LogLevel;
  scope?: string;
  /** Sink used for serialized lines; defaults to stdout/stderr. */
  sink?: (line: string, level: LogLevel) => void;
  /** Additional fields merged into every record. */
  base?: Record<string, unknown>;
}

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  child(scope: string, fields?: Record<string, unknown>): Logger;
  /** Formats a record exactly as it would be emitted (used by tests + SSE). */
  serialize(level: LogLevel, message: string, fields?: Record<string, unknown>): LogRecord;
  level: LogLevel;
}

function defaultSink(line: string, level: LogLevel): void {
  if (level === 'error' || level === 'warn') {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const state: { level: LogLevel; scope: string; base: Record<string, unknown> } = {
    level: options.level ?? 'info',
    scope: options.scope ?? 'hub',
    base: options.base ?? {},
  };
  const sink = options.sink ?? defaultSink;

  const serialize = (level: LogLevel, message: string, fields?: Record<string, unknown>): LogRecord => {
    const merged = redact({ ...state.base, ...fields }) as Record<string, unknown>;
    const record: LogRecord = {
      time: new Date().toISOString(),
      level,
      scope: state.scope,
      msg: redactText(message),
      ...merged,
    };
    return record;
  };

  const emit = (level: LogLevel, message: string, fields?: Record<string, unknown>): void => {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[state.level]) return;
    let line: string;
    try {
      line = JSON.stringify(serialize(level, message, fields));
    } catch {
      line = JSON.stringify({ time: new Date().toISOString(), level, scope: state.scope, msg: redactText(message) });
    }
    sink(line, level);
  };

  const logger: Logger = {
    get level(): LogLevel {
      return state.level;
    },
    set level(next: LogLevel) {
      state.level = next;
    },
    debug: (message, fields) => emit('debug', message, fields),
    info: (message, fields) => emit('info', message, fields),
    warn: (message, fields) => emit('warn', message, fields),
    error: (message, fields) => emit('error', message, fields),
    serialize,
    child: (scope, fields) =>
      createLogger({
        level: state.level,
        scope: `${state.scope}:${scope}`,
        base: { ...state.base, ...fields },
        sink,
      }),
  };

  return logger;
}

/** Process-wide root logger; `LOG_LEVEL` is honoured by `getEnv()`. */
export const rootLogger = createLogger({ scope: 'hub' });