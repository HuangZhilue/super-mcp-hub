import { EventEmitter } from 'node:events';
import type { AuditLogRow, HubDatabase, SqlValue } from './db.js';
import { redact, redactText, rootLogger, type LogLevel, type Logger } from './logger.js';

export const MAX_AUDIT_ARGS_BYTES = 8 * 1024;
export const MAX_AUDIT_SUMMARY_CHARS = 500;
export const MAX_AUDIT_ERROR_CHARS = 1000;

export type AuditLogStatus = 'running' | 'completed';

export interface AuditLogInput {
  level?: LogLevel;
  event: string;
  toolName?: string;
  serverId?: string;
  profile?: string;
  clientId?: string;
  ip?: string;
  ok: boolean;
  durationMs?: number;
  args?: unknown;
  resultSummary?: string;
  error?: string;
}

export interface AuditLogStartInput {
  ts?: number;
  level?: LogLevel;
  event: string;
  toolName?: string;
  serverId?: string;
  profile?: string;
  clientId?: string;
  ip?: string;
  args?: unknown;
}

export interface AuditLogFinishInput {
  level?: LogLevel;
  serverId?: string;
  ok: boolean;
  durationMs?: number;
  resultSummary?: string;
  error?: string;
}

export interface AuditLogEntry {
  id?: number;
  ts: number;
  status?: AuditLogStatus;
  level: LogLevel;
  event: string;
  toolName: string | null;
  serverId: string | null;
  profile: string | null;
  clientId: string | null;
  ip: string | null;
  ok: boolean;
  durationMs: number | null;
  argsRedacted: string | null;
  resultSummary: string | null;
  error: string | null;
}

export interface AuditQueryOptions {
  limit?: number;
  offset?: number;
  toolName?: string;
  event?: string;
  ok?: boolean;
}

export interface AuditServiceOptions {
  db?: HubDatabase;
  logger?: Logger;
  now?: () => number;
}

function truncateChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const suffix = '…[truncated]';
  if (maxChars <= suffix.length) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - suffix.length)}${suffix}`;
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffix = '…[truncated]';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (maxBytes <= suffixBytes) {
    return Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
  }
  const budget = maxBytes - suffixBytes;
  let bytes = 0;
  let end = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const len = cp > 0xffff ? 2 : 1;
    const cpBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + cpBytes > budget) break;
    bytes += cpBytes;
    i += len;
    end = i;
  }
  return `${text.slice(0, end)}${suffix}`;
}

function serializeRedactedArgs(args: unknown): string | null {
  if (args === undefined) return null;
  try {
    const redacted = redact(args);
    const json = JSON.stringify(redacted);
    if (json === undefined) return null;
    return truncateUtf8Bytes(json, MAX_AUDIT_ARGS_BYTES);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return truncateUtf8Bytes(JSON.stringify({ serializationError: redactText(msg) }), MAX_AUDIT_ARGS_BYTES);
  }
}

function mapRowToEntry(row: AuditLogRow, status: AuditLogStatus = 'completed'): AuditLogEntry {
  const level =
    row.level === 'debug' || row.level === 'info' || row.level === 'warn' || row.level === 'error'
      ? row.level
      : 'info';
  return {
    id: row.id,
    ts: row.ts,
    status,
    level,
    event: row.event,
    toolName: row.tool_name,
    serverId: row.server_id,
    profile: row.profile,
    clientId: row.client_id,
    ip: row.ip,
    ok: row.ok === 1,
    durationMs: row.duration_ms,
    argsRedacted: row.args_redacted,
    resultSummary: row.result_summary,
    error: row.error,
  };
}

/**
 * Persists redacted audit records to SQLite (`audit_logs`) and broadcasts each
 * entry via `emitter` for real-time Admin SSE streaming.
 */
export class AuditService {
  readonly emitter = new EventEmitter();
  private readonly db?: HubDatabase;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly activeEntries = new Map<number, AuditLogEntry>();

  constructor(options: AuditServiceOptions = {}) {
    this.db = options.db;
    this.logger = options.logger ?? rootLogger.child('audit');
    this.now = options.now ?? (() => Date.now());
  }

  private emitEvent(eventName: 'audit' | 'audit:start', entry: AuditLogEntry): void {
    for (const listener of this.emitter.listeners(eventName)) {
      try {
        (listener as (item: AuditLogEntry) => void)(entry);
      } catch (err) {
        this.logger.warn('audit listener threw error', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  onAudit(listener: (entry: AuditLogEntry) => void): () => void {
    this.emitter.on('audit', listener);
    return () => {
      this.emitter.off('audit', listener);
    };
  }

  onAuditStart(listener: (entry: AuditLogEntry) => void): () => void {
    this.emitter.on('audit:start', listener);
    return () => {
      this.emitter.off('audit:start', listener);
    };
  }

  /**
   * Subscribes to both in-progress start events and finalized audit entries for
   * live SSE streaming (Network-panel style lifecycle updates).
   */
  onAuditStream(listener: (entry: AuditLogEntry) => void): () => void {
    const unsubStart = this.onAuditStart(listener);
    const unsubAudit = this.onAudit(listener);
    return () => {
      unsubStart();
      unsubAudit();
    };
  }

  start(input: AuditLogStartInput): AuditLogEntry {
    const ts = input.ts ?? this.now();
    const level: LogLevel = input.level ?? 'info';
    const argsRedacted = serializeRedactedArgs(input.args);

    const entry: AuditLogEntry = {
      ts,
      status: 'running',
      level,
      event: input.event,
      toolName: input.toolName ?? null,
      serverId: input.serverId ?? null,
      profile: input.profile ?? null,
      clientId: input.clientId ?? null,
      ip: input.ip ?? null,
      ok: true,
      durationMs: null,
      argsRedacted,
      resultSummary: null,
      error: null,
    };

    if (this.db && !this.db.isClosed) {
      try {
        const id = this.db.insert(
          `INSERT INTO audit_logs (
            ts, level, event, tool_name, server_id, profile, client_id, ip, ok, duration_ms, args_redacted, result_summary, error
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            entry.ts,
            entry.level,
            entry.event,
            entry.toolName,
            entry.serverId,
            entry.profile,
            entry.clientId,
            entry.ip,
            1,
            null,
            entry.argsRedacted,
            null,
            null,
          ],
        );
        entry.id = id;
        this.activeEntries.set(id, entry);
      } catch (err) {
        this.logger.warn('failed to write pending audit_logs row', {
          event: entry.event,
          toolName: entry.toolName,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.emitEvent('audit:start', entry);
    return entry;
  }

  finish(started: AuditLogEntry, input: AuditLogFinishInput): AuditLogEntry {
    const level: LogLevel = input.level ?? (input.ok ? 'info' : 'warn');
    const resultSummary =
      input.resultSummary !== undefined
        ? truncateChars(redactText(input.resultSummary), MAX_AUDIT_SUMMARY_CHARS)
        : null;
    const errorText =
      input.error !== undefined ? truncateChars(redactText(input.error), MAX_AUDIT_ERROR_CHARS) : null;
    const durationMs =
      input.durationMs !== undefined ? input.durationMs : Math.max(0, this.now() - started.ts);

    const entry: AuditLogEntry = {
      ...started,
      status: 'completed',
      level,
      serverId: input.serverId ?? started.serverId,
      ok: input.ok,
      durationMs,
      resultSummary,
      error: errorText,
    };

    if (started.id !== undefined) {
      this.activeEntries.delete(started.id);
    }

    if (this.db && !this.db.isClosed) {
      try {
        if (entry.id !== undefined) {
          this.db.run(
            `UPDATE audit_logs
             SET level = ?, server_id = ?, ok = ?, duration_ms = ?, result_summary = ?, error = ?
             WHERE id = ?`,
            [
              entry.level,
              entry.serverId,
              entry.ok ? 1 : 0,
              entry.durationMs,
              entry.resultSummary,
              entry.error,
              entry.id,
            ],
          );
        } else {
          const id = this.db.insert(
            `INSERT INTO audit_logs (
              ts, level, event, tool_name, server_id, profile, client_id, ip, ok, duration_ms, args_redacted, result_summary, error
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              entry.ts,
              entry.level,
              entry.event,
              entry.toolName,
              entry.serverId,
              entry.profile,
              entry.clientId,
              entry.ip,
              entry.ok ? 1 : 0,
              entry.durationMs,
              entry.argsRedacted,
              entry.resultSummary,
              entry.error,
            ],
          );
          entry.id = id;
        }
      } catch (err) {
        this.logger.warn('failed to finalize audit_logs row', {
          id: entry.id,
          event: entry.event,
          toolName: entry.toolName,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.emitEvent('audit', entry);
    return entry;
  }

  record(input: AuditLogInput): AuditLogEntry {
    const ts = this.now();
    const level: LogLevel = input.level ?? (input.ok ? 'info' : 'warn');
    const argsRedacted = serializeRedactedArgs(input.args);
    const resultSummary =
      input.resultSummary !== undefined
        ? truncateChars(redactText(input.resultSummary), MAX_AUDIT_SUMMARY_CHARS)
        : null;
    const errorText =
      input.error !== undefined ? truncateChars(redactText(input.error), MAX_AUDIT_ERROR_CHARS) : null;

    const entry: AuditLogEntry = {
      ts,
      status: 'completed',
      level,
      event: input.event,
      toolName: input.toolName ?? null,
      serverId: input.serverId ?? null,
      profile: input.profile ?? null,
      clientId: input.clientId ?? null,
      ip: input.ip ?? null,
      ok: input.ok,
      durationMs: input.durationMs ?? null,
      argsRedacted,
      resultSummary,
      error: errorText,
    };

    if (this.db && !this.db.isClosed) {
      try {
        const id = this.db.insert(
          `INSERT INTO audit_logs (
            ts, level, event, tool_name, server_id, profile, client_id, ip, ok, duration_ms, args_redacted, result_summary, error
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            entry.ts,
            entry.level,
            entry.event,
            entry.toolName,
            entry.serverId,
            entry.profile,
            entry.clientId,
            entry.ip,
            entry.ok ? 1 : 0,
            entry.durationMs,
            entry.argsRedacted,
            entry.resultSummary,
            entry.error,
          ],
        );
        entry.id = id;
      } catch (err) {
        this.logger.warn('failed to write audit_logs row', {
          event: entry.event,
          toolName: entry.toolName,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.emitEvent('audit', entry);
    return entry;
  }

  listRecent(options: AuditQueryOptions = {}): AuditLogEntry[] {
    if (!this.db || this.db.isClosed) return [];

    const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? 100)), 500);
    const offset = Math.max(0, Math.trunc(options.offset ?? 0));

    const where: string[] = [];
    const params: SqlValue[] = [];

    if (options.toolName) {
      where.push('tool_name = ?');
      params.push(options.toolName);
    }
    if (options.event) {
      where.push('event = ?');
      params.push(options.event);
    }
    if (options.ok !== undefined) {
      where.push('ok = ?');
      params.push(options.ok ? 1 : 0);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = this.db.all<AuditLogRow>(
      `SELECT id, ts, level, event, tool_name, server_id, profile, client_id, ip, ok, duration_ms, args_redacted, result_summary, error
       FROM audit_logs
       ${whereSql}
       ORDER BY ts DESC, id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );

    return rows.map((row) =>
      mapRowToEntry(row, this.activeEntries.has(row.id) ? 'running' : 'completed'),
    );
  }
}
