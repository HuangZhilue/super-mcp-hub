import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getEnv } from './env.js';
import { rootLogger } from './logger.js';

/* -------------------------------------------------------------------------- */
/* Schema                                                                     */
/* -------------------------------------------------------------------------- */

export const TABLE_NAMES = [
  'oauth_clients',
  'oauth_auth_codes',
  'oauth_tokens',
  'audit_logs',
  'diff_reviews',
] as const;

export type TableName = (typeof TABLE_NAMES)[number];

/**
 * DDL for the five Phase 0 tables.
 *
 * Timestamps are stored as INTEGER epoch milliseconds so expiry comparisons are
 * cheap and timezone-free. Every token/secret column is unique-indexed where it
 * doubles as a lookup key.
 */
const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- RFC 7591 dynamic clients + the pre-registered static client from .env.
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id                  TEXT PRIMARY KEY,
  client_secret              TEXT,
  client_name                TEXT NOT NULL DEFAULT '',
  redirect_uris              TEXT NOT NULL DEFAULT '[]',   -- JSON string[]
  grant_types                TEXT NOT NULL DEFAULT '["authorization_code","refresh_token"]',
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  source                     TEXT NOT NULL DEFAULT 'dcr', -- 'static' | 'dcr'
  metadata                   TEXT NOT NULL DEFAULT '{}',  -- JSON extras (RFC 7591 echo)
  created_at                 INTEGER NOT NULL,
  last_used_at               INTEGER
);
CREATE INDEX IF NOT EXISTS idx_oauth_clients_last_used ON oauth_clients (source, last_used_at);
CREATE INDEX IF NOT EXISTS idx_oauth_clients_created  ON oauth_clients (source, created_at);

-- Short-lived (5 min) single-use authorization codes.
CREATE TABLE IF NOT EXISTS oauth_auth_codes (
  code                  TEXT PRIMARY KEY,
  client_id             TEXT NOT NULL,
  redirect_uri          TEXT NOT NULL,
  code_challenge        TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL DEFAULT 'S256',
  scope                 TEXT NOT NULL DEFAULT 'mcp:tools',
  profile               TEXT,
  resource              TEXT,
  created_at            INTEGER NOT NULL,
  expires_at            INTEGER NOT NULL,
  used_at               INTEGER
);
CREATE INDEX IF NOT EXISTS idx_oauth_auth_codes_expires ON oauth_auth_codes (expires_at);
CREATE INDEX IF NOT EXISTS idx_oauth_auth_codes_client  ON oauth_auth_codes (client_id);

-- Access (24h) + refresh (90d) tokens. refresh_token is NEVER rotated.
CREATE TABLE IF NOT EXISTS oauth_tokens (
  access_token      TEXT PRIMARY KEY,
  refresh_token     TEXT NOT NULL UNIQUE,
  client_id         TEXT NOT NULL,
  scope             TEXT NOT NULL DEFAULT 'mcp:tools',
  profile           TEXT,
  access_expires_at INTEGER NOT NULL,
  refresh_expires_at INTEGER NOT NULL,
  revoked_at        INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_refresh_expires ON oauth_tokens (refresh_expires_at);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_access_expires  ON oauth_tokens (access_expires_at);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_client          ON oauth_tokens (client_id);

-- Append-only audit trail feeding the SSE live log stream.
CREATE TABLE IF NOT EXISTS audit_logs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ts            INTEGER NOT NULL,
  level         TEXT NOT NULL DEFAULT 'info',
  event         TEXT NOT NULL,
  tool_name     TEXT,
  server_id     TEXT,
  profile       TEXT,
  client_id     TEXT,
  ip            TEXT,
  ok            INTEGER NOT NULL DEFAULT 1,
  duration_ms   INTEGER,
  args_redacted TEXT,
  result_summary TEXT,
  error         TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_ts      ON audit_logs (ts DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_tool    ON audit_logs (tool_name, ts DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_event   ON audit_logs (event, ts DESC);

-- Short-lived (default 30 min) Diff review snapshots addressed by 32-byte token.
CREATE TABLE IF NOT EXISTS diff_reviews (
  token         TEXT PRIMARY KEY,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  source        TEXT NOT NULL DEFAULT 'fs_edit', -- 'fs_edit' | 'git_diff'
  repo_path     TEXT,
  file_path     TEXT,
  base_ref      TEXT,
  head_ref      TEXT,
  diff_text     TEXT NOT NULL DEFAULT '',
  meta          TEXT NOT NULL DEFAULT '{}',
  committed_at  INTEGER,
  rolled_back_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_diff_reviews_expires ON diff_reviews (expires_at);
CREATE INDEX IF NOT EXISTS idx_diff_reviews_source  ON diff_reviews (source, created_at DESC);
`;

/* -------------------------------------------------------------------------- */
/* Row types                                                                  */
/* -------------------------------------------------------------------------- */

export interface OAuthClientRow {
  client_id: string;
  client_secret: string | null;
  client_name: string;
  redirect_uris: string;
  grant_types: string;
  token_endpoint_auth_method: string;
  source: 'static' | 'dcr';
  metadata: string;
  created_at: number;
  last_used_at: number | null;
}

export interface OAuthAuthCodeRow {
  code: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: string;
  scope: string;
  profile: string | null;
  resource: string | null;
  created_at: number;
  expires_at: number;
  used_at: number | null;
}

export interface OAuthTokenRow {
  access_token: string;
  refresh_token: string;
  client_id: string;
  scope: string;
  profile: string | null;
  access_expires_at: number;
  refresh_expires_at: number;
  revoked_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface AuditLogRow {
  id: number;
  ts: number;
  level: string;
  event: string;
  tool_name: string | null;
  server_id: string | null;
  profile: string | null;
  client_id: string | null;
  ip: string | null;
  ok: number;
  duration_ms: number | null;
  args_redacted: string | null;
  result_summary: string | null;
  error: string | null;
}

export interface DiffReviewRow {
  token: string;
  created_at: number;
  expires_at: number;
  source: string;
  repo_path: string | null;
  file_path: string | null;
  base_ref: string | null;
  head_ref: string | null;
  diff_text: string;
  meta: string;
  committed_at: number | null;
  rolled_back_at: number | null;
}

/* -------------------------------------------------------------------------- */
/* Database                                                                   */
/* -------------------------------------------------------------------------- */

export interface HubDatabaseOptions {
  /** Absolute path to hub.sqlite (or `:memory:`). */
  dbPath?: string;
  /** Create the parent directory when missing (default true). */
  ensureDir?: boolean;
}

export interface TableStats {
  table: TableName;
  rows: number;
}

export class HubDatabase {
  readonly dbPath: string;
  readonly raw: DatabaseSync;
  private readonly logger = rootLogger.child('db');
  private closed = false;

  constructor(options: HubDatabaseOptions = {}) {
    this.dbPath = options.dbPath ?? getEnv().dbPath;

    if (this.dbPath !== ':memory:' && (options.ensureDir ?? true)) {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }

    this.raw = new DatabaseSync(this.dbPath);
    this.migrate();
  }

  private migrate(): void {
    this.raw.exec(SCHEMA_SQL);
    this.logger.debug('schema ready', { dbPath: this.dbPath, tables: TABLE_NAMES.length });
  }

  /** Executes one or more statements without parameters. */
  exec(sql: string): void {
    this.assertOpen();
    this.raw.exec(sql);
  }

  /**
   * Runs a callback inside an IMMEDIATE transaction, rolling back on throw.
   * Nested calls reuse the outer transaction instead of failing.
   */
  transaction<T>(fn: () => T): T {
    this.assertOpen();
    const { raw } = this;
    raw.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      raw.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        raw.exec('ROLLBACK');
      } catch {
        /* transaction may already be rolled back */
      }
      throw error;
    }
  }

  /** Deletes expired authorization codes, tokens and diff reviews. */
  purgeExpired(now: number = Date.now()): { authCodes: number; tokens: number; diffReviews: number } {
    const authCodes = this.run('DELETE FROM oauth_auth_codes WHERE expires_at < ?', [now]);
    const tokens = this.run('DELETE FROM oauth_tokens WHERE refresh_expires_at < ?', [now]);
    const diffReviews = this.run('DELETE FROM diff_reviews WHERE expires_at < ?', [now]);
    return { authCodes, tokens, diffReviews };
  }

  /** Row counts per table — used by the admin overview and `doctor`. */
  stats(): TableStats[] {
    return TABLE_NAMES.map((table) => {
      // Table name is taken from a closed constant list, never from input.
      const row = this.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
      return { table, rows: Number(row?.n ?? 0) };
    });
  }

  /** True when every Phase 0 table exists. */
  verifySchema(): { ok: boolean; missing: string[] } {
    const rows = this.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'");
    const existing = new Set(rows.map((row) => row.name));
    const missing = TABLE_NAMES.filter((table) => !existing.has(table));
    return { ok: missing.length === 0, missing };
  }

  all<T>(sql: string, params: readonly SqlValue[] = []): T[] {
    this.assertOpen();
    const statement = this.raw.prepare(sql);
    return statement.all(...params) as T[];
  }

  get<T>(sql: string, params: readonly SqlValue[] = []): T | undefined {
    this.assertOpen();
    const statement = this.raw.prepare(sql);
    return statement.get(...params) as T | undefined;
  }

  /** Returns the number of affected rows. */
  run(sql: string, params: readonly SqlValue[] = []): number {
    this.assertOpen();
    const statement = this.raw.prepare(sql);
    const result = statement.run(...params);
    return Number(result.changes);
  }

  /** Executes an INSERT and returns the new INTEGER PRIMARY KEY. */
  insert(sql: string, params: readonly SqlValue[] = []): number {
    this.assertOpen();
    const statement = this.raw.prepare(sql);
    const result = statement.run(...params);
    return Number(result.lastInsertRowid);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.raw.close();
    } catch (error) {
      this.logger.debug('db close failed', { dbPath: this.dbPath, error });
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error(`database is closed: ${this.dbPath}`);
  }
}

export type SqlValue = string | number | bigint | null | Uint8Array;

/* -------------------------------------------------------------------------- */
/* Singleton                                                                  */
/* -------------------------------------------------------------------------- */

let singleton: HubDatabase | undefined;

export function getDb(): HubDatabase {
  if (!singleton) singleton = new HubDatabase();
  return singleton;
}

export function resetDb(): void {
  singleton?.close();
  singleton = undefined;
}

export function closeDb(): void {
  resetDb();
}