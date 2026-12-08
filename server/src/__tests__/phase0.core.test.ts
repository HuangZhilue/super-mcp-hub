import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';

import {
  ConfigStore,
  ConfigValidationError,
  createDefaultConfig,
  hubConfigSchema,
  resolveCodingMode,
} from '../core/config.store.js';
import { HubDatabase, TABLE_NAMES } from '../core/db.js';
import { createLogger, redact, redactText } from '../core/logger.js';
import { parseEnv, EnvValidationError } from '../core/env.js';
import { createProcessReaper, isProcessAlive, killProcessTree } from '../core/process.util.js';
import { createAdminApp, createGatewayApp, installShutdownHandlers, isGatewayPathAllowed, startHub, type HubInstance } from '../index.js';

/* -------------------------------------------------------------------------- */
/* Test scaffolding                                                           */
/* -------------------------------------------------------------------------- */

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hub-p0-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort on Windows (WAL files may be briefly locked) */
    }
  }
});

const silentLogger = createLogger({ level: 'error', sink: () => {} });

const baseEnv = {
  NODE_ENV: 'test',
  HUB_PUBLIC_URL: 'https://mcp.example.com',
  GATEWAY_PORT: '3333',
  ADMIN_PORT: '3334',
  OAUTH_CLIENT_ID: 'static-client',
  OAUTH_CLIENT_SECRET: 'static-secret-value',
  HUB_MASTER_PASSWORD: 'master-password-0123456789',
  OAUTH_EXTRA_REDIRECT_PREFIXES: 'http://127.0.0.1:8976/, http://localhost:3000/',
  DATA_DIR: './data',
  CONFIG_PATH: './config/hub.config.json',
  LOG_LEVEL: 'error',
} as const;

function withEnv(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const merged: Record<string, string | undefined> = { ...baseEnv, ...overrides };
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(merged)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* env.ts                                                                     */
/* -------------------------------------------------------------------------- */

describe('core/env', () => {
  it('parses defaults, resolves paths and normalises the public URL', () => {
    const env = parseEnv(withEnv({ HUB_PUBLIC_URL: 'https://mcp.example.com///' }));
    expect(env.gatewayPort).toBe(3333);
    expect(env.adminPort).toBe(3334);
    expect(env.hubPublicUrl).toBe('https://mcp.example.com');
    expect(env.dbPath.endsWith('hub.sqlite')).toBe(true);
    expect(path.isAbsolute(env.dataDir)).toBe(true);
    expect(path.isAbsolute(env.configPath)).toBe(true);
    expect(env.oauthExtraRedirectPrefixes).toEqual(['http://127.0.0.1:8976/', 'http://localhost:3000/']);
  });

  it('treats blank optional secrets as undefined', () => {
    const env = parseEnv(withEnv({ OAUTH_CLIENT_ID: '', OAUTH_CLIENT_SECRET: '', HUB_MASTER_PASSWORD: '' }));
    expect(env.oauthClientId).toBeUndefined();
    expect(env.oauthClientSecret).toBeUndefined();
    expect(env.hubMasterPassword).toBeUndefined();
  });

  it('rejects a duplicate gateway/admin port', () => {
    expect(() => parseEnv(withEnv({ ADMIN_PORT: '3333' }))).toThrow(EnvValidationError);
  });

  it('rejects a half-configured static OAuth client and a short master password', () => {
    expect(() => parseEnv(withEnv({ OAUTH_CLIENT_SECRET: undefined }))).toThrow(/OAUTH_CLIENT_ID and OAUTH_CLIENT_SECRET/);
    expect(() => parseEnv(withEnv({ HUB_MASTER_PASSWORD: 'short' }))).toThrow(/at least 16 characters/);
  });

  it('rejects non-numeric ports and invalid public URLs', () => {
    expect(() => parseEnv(withEnv({ GATEWAY_PORT: 'abc' }))).toThrow(EnvValidationError);
    expect(() => parseEnv(withEnv({ HUB_PUBLIC_URL: 'not-a-url' }))).toThrow(EnvValidationError);
  });
});

/* -------------------------------------------------------------------------- */
/* config.store.ts                                                            */
/* -------------------------------------------------------------------------- */

describe('core/config.store', () => {
  it('initialises the default config when the file is missing', async () => {
    const dir = makeTempDir('config-init');
    const configPath = path.join(dir, 'hub.config.json');
    const store = new ConfigStore({ configPath });

    expect(store.exists()).toBe(false);
    const { created, config } = await store.ensureInitialized();

    expect(created).toBe(true);
    expect(store.exists()).toBe(true);
    expect(config.codingMode).toBe('direct');
    expect(config.exposeMode).toBe('flat');
    expect(config.publicDiffReview).toBe(false);
    expect(config.activeProfile).toBe('coding');
    expect(config.profiles.coding?.enabledBuiltinTools).toContain('fs_edit');

    const onDisk = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    expect(onDisk.codingMode).toBe('direct');
    expect(onDisk.exposeMode).toBe('flat');
  });

  it('auto-initialises on load() and keeps codingMode === "direct" by default', async () => {
    const dir = makeTempDir('config-load');
    const store = new ConfigStore({ configPath: path.join(dir, 'hub.config.json') });

    const config = await store.load();
    expect(config.codingMode).toBe('direct');
    expect(resolveCodingMode(config)).toBe('direct');
    expect(store.cachedConfig?.codingMode).toBe('direct');
  });

  it('persists atomically and leaves no temp files behind', async () => {
    const dir = makeTempDir('config-atomic');
    const configPath = path.join(dir, 'hub.config.json');
    const store = new ConfigStore({ configPath });
    await store.ensureInitialized();

    const updated = await store.update((current) => {
      current.codingMode = 'handoff';
      current.exposeMode = 'meta';
      current.workspaceRoots = ['D:\\Projects\\demo'];
      current.profiles.coding!.label = '重构模式';
      return current;
    });

    expect(updated.codingMode).toBe('handoff');
    expect(updated.exposeMode).toBe('meta');

    const onDisk = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { codingMode: string; workspaceRoots: string[] };
    expect(onDisk.codingMode).toBe('handoff');
    expect(onDisk.workspaceRoots).toEqual(['D:\\Projects\\demo']);

    const leftovers = fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
    expect(leftovers).toEqual([]);

    // Round-trip through a fresh store to prove the file is readable/valid.
    const reopened = await new ConfigStore({ configPath }).load();
    expect(reopened.codingMode).toBe('handoff');
    expect(reopened.profiles.coding?.label).toBe('重构模式');
  });

  it('rejects an unknown activeProfile and profile-level codingMode overrides', async () => {
    const dir = makeTempDir('config-validate');
    const store = new ConfigStore({ configPath: path.join(dir, 'hub.config.json') });
    await store.ensureInitialized();

    await expect(
      store.update((current) => {
        current.activeProfile = 'does-not-exist';
        return current;
      }),
    ).rejects.toThrow();

    const config = await store.update((current) => {
      current.codingMode = 'direct';
      current.profiles.coding!.codingMode = 'handoff';
      return current;
    });
    expect(resolveCodingMode(config, 'coding')).toBe('handoff');
    expect(resolveCodingMode(config, 'unknown-profile')).toBe('direct');
  });

  it('raises a readable error for malformed JSON and schema violations', async () => {
    const dir = makeTempDir('config-broken');
    const configPath = path.join(dir, 'hub.config.json');

    fs.writeFileSync(configPath, '{ not json', 'utf8');
    await expect(new ConfigStore({ configPath }).load()).rejects.toThrow(ConfigValidationError);

    fs.writeFileSync(configPath, JSON.stringify({ exposeMode: 'nope' }), 'utf8');
    await expect(new ConfigStore({ configPath }).load()).rejects.toThrow(ConfigValidationError);
  });

  it('createDefaultConfig round-trips through the zod schema', () => {
    const config = createDefaultConfig({ codingMode: 'handoff' });
    expect(hubConfigSchema.parse(config).codingMode).toBe('handoff');
    expect(config.blockedCommandPatterns.length).toBeGreaterThan(0);
    expect(config.protectedBranches).toEqual(['main', 'master']);
  });
});

/* -------------------------------------------------------------------------- */
/* db.ts                                                                      */
/* -------------------------------------------------------------------------- */

describe('core/db', () => {
  it('creates all five tables with indices and passes verifySchema()', () => {
    const db = new HubDatabase({ dbPath: ':memory:' });
    try {
      const tables = db
        .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .map((row) => row.name);
      for (const table of TABLE_NAMES) expect(tables).toContain(table);

      expect(db.verifySchema()).toEqual({ ok: true, missing: [] });

      const indices = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'").map((r) => r.name);
      expect(indices).toContain('idx_oauth_clients_last_used');
      expect(indices).toContain('idx_oauth_auth_codes_expires');
      expect(indices).toContain('idx_oauth_tokens_refresh_expires');
      expect(indices).toContain('idx_audit_logs_ts');
      expect(indices).toContain('idx_diff_reviews_expires');
    } finally {
      db.close();
    }
  });

  it('supports CRUD on oauth_clients', () => {
    const db = new HubDatabase({ dbPath: ':memory:' });
    try {
      const now = Date.now();
      db.run(
        'INSERT INTO oauth_clients (client_id, client_secret, client_name, redirect_uris, token_endpoint_auth_method, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ['dcr_abc', null, 'Gemini', JSON.stringify(['https://oauth-redirect.googleusercontent.com/r/x']), 'none', 'dcr', now],
      );

      const inserted = db.get<{ client_id: string; source: string; created_at: number }>(
        'SELECT client_id, source, created_at FROM oauth_clients WHERE client_id = ?',
        ['dcr_abc'],
      );
      expect(inserted).toEqual({ client_id: 'dcr_abc', source: 'dcr', created_at: now });

      expect(db.run('UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?', [now + 5, 'dcr_abc'])).toBe(1);
      expect(db.get<{ last_used_at: number }>('SELECT last_used_at FROM oauth_clients WHERE client_id = ?', ['dcr_abc']))
        .toEqual({ last_used_at: now + 5 });

      expect(db.run('DELETE FROM oauth_clients WHERE client_id = ?', ['dcr_abc'])).toBe(1);
      expect(db.get('SELECT client_id FROM oauth_clients WHERE client_id = ?', ['dcr_abc'])).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('supports CRUD on auth codes, tokens, audit logs and diff reviews', () => {
    const db = new HubDatabase({ dbPath: ':memory:' });
    try {
      const now = Date.now();

      db.run(
        'INSERT INTO oauth_auth_codes (code, client_id, redirect_uri, code_challenge, scope, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ['code-1', 'dcr_abc', 'https://oauth-redirect.googleusercontent.com/r/x', 'challenge', 'mcp:tools', now, now + 300_000],
      );
      expect(db.get<{ code: string }>('SELECT code FROM oauth_auth_codes WHERE code = ?', ['code-1'])).toEqual({ code: 'code-1' });
      expect(db.run('UPDATE oauth_auth_codes SET used_at = ? WHERE code = ?', [now, 'code-1'])).toBe(1);

      db.run(
        'INSERT INTO oauth_tokens (access_token, refresh_token, client_id, scope, access_expires_at, refresh_expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ['at-1', 'rt-1', 'dcr_abc', 'mcp:tools', now + 86_400_000, now + 7_776_000_000, now, now],
      );
      const token = db.get<{ access_token: string; refresh_token: string }>(
        'SELECT access_token, refresh_token FROM oauth_tokens WHERE refresh_token = ?',
        ['rt-1'],
      );
      expect(token).toEqual({ access_token: 'at-1', refresh_token: 'rt-1' });

      const auditId = db.insert(
        'INSERT INTO audit_logs (ts, level, event, tool_name, ok, args_redacted) VALUES (?, ?, ?, ?, ?, ?)',
        [now, 'info', 'tools/call', 'fs_read', 1, '{"filePath":"a.ts"}'],
      );
      expect(auditId).toBeGreaterThan(0);
      expect(db.get<{ tool_name: string }>('SELECT tool_name FROM audit_logs WHERE id = ?', [auditId])).toEqual({
        tool_name: 'fs_read',
      });

      db.run(
        'INSERT INTO diff_reviews (token, created_at, expires_at, source, file_path, diff_text) VALUES (?, ?, ?, ?, ?, ?)',
        ['tok-1', now, now + 1_800_000, 'fs_edit', 'a.ts', '--- a\n+++ b\n'],
      );
      expect(db.get<{ source: string }>('SELECT source FROM diff_reviews WHERE token = ?', ['tok-1'])).toEqual({ source: 'fs_edit' });

      expect(db.run('DELETE FROM diff_reviews WHERE token = ?', ['tok-1'])).toBe(1);
    } finally {
      db.close();
    }
  });

  it('purges expired rows and reports per-table stats', () => {
    const db = new HubDatabase({ dbPath: ':memory:' });
    try {
      const now = Date.now();
      db.run(
        'INSERT INTO oauth_auth_codes (code, client_id, redirect_uri, code_challenge, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
        ['expired-code', 'c', 'https://x', 'ch', now - 10_000, now - 5_000],
      );
      db.run(
        'INSERT INTO oauth_auth_codes (code, client_id, redirect_uri, code_challenge, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
        ['live-code', 'c', 'https://x', 'ch', now, now + 300_000],
      );
      db.run(
        'INSERT INTO diff_reviews (token, created_at, expires_at, diff_text) VALUES (?, ?, ?, ?)',
        ['expired-review', now - 10_000, now - 1, 'diff'],
      );

      const purged = db.purgeExpired(now);
      expect(purged.authCodes).toBe(1);
      expect(purged.diffReviews).toBe(1);

      const codes = db.all<{ code: string }>('SELECT code FROM oauth_auth_codes');
      expect(codes.map((row) => row.code)).toEqual(['live-code']);

      const stats = db.stats();
      expect(stats).toHaveLength(TABLE_NAMES.length);
      expect(stats.find((row) => row.table === 'oauth_auth_codes')?.rows).toBe(1);
    } finally {
      db.close();
    }
  });

  it('rolls back a transaction when the callback throws', () => {
    const db = new HubDatabase({ dbPath: ':memory:' });
    try {
      expect(() =>
        db.transaction(() => {
          db.run("INSERT INTO audit_logs (ts, event) VALUES (?, 'x')", [Date.now()]);
          throw new Error('boom');
        }),
      ).toThrow('boom');
      expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_logs')?.n).toBe(0);
    } finally {
      db.close();
    }
  });

  it('persists to a real file and refuses use after close()', () => {
    const dir = makeTempDir('db-file');
    const dbPath = path.join(dir, 'nested', 'hub.sqlite');
    const db = new HubDatabase({ dbPath });
    expect(fs.existsSync(dbPath)).toBe(true);
    db.run("INSERT INTO audit_logs (ts, event) VALUES (?, 'persisted')", [Date.now()]);
    db.close();
    expect(db.isClosed).toBe(true);
    expect(() => db.all('SELECT 1')).toThrow(/database is closed/);

    const reopened = new HubDatabase({ dbPath });
    try {
      expect(reopened.get<{ event: string }>("SELECT event FROM audit_logs WHERE event = 'persisted'")).toEqual({
        event: 'persisted',
      });
    } finally {
      reopened.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* logger.ts                                                                  */
/* -------------------------------------------------------------------------- */

describe('core/logger', () => {
  it('redacts secret-ish keys recursively', () => {
    const input = {
      client_id: 'public-id',
      client_secret: 'super-secret-value',
      nested: {
        authorization: 'Bearer abcdefghijklmnop',
        password: 'p@ssw0rd',
        apiKey: 'key-value',
        safe: 'visible',
      },
      list: [{ refresh_token: 'rt-value', label: 'ok' }],
    };

    const output = redact(input) as Record<string, unknown>;
    expect(output.client_secret).toBe('[REDACTED]');
    expect(output.client_id).toBe('public-id');

    const nested = output.nested as Record<string, unknown>;
    expect(nested.authorization).toBe('[REDACTED]');
    expect(nested.password).toBe('[REDACTED]');
    expect(nested.apiKey).toBe('[REDACTED]');
    expect(nested.safe).toBe('visible');

    const first = (output.list as Array<Record<string, unknown>>)[0]!;
    expect(first.refresh_token).toBe('[REDACTED]');
    expect(first.label).toBe('ok');
  });

  it('masks bearer tokens, connection strings and API keys inside free text', () => {
    expect(redactText('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig')).not.toMatch(/eyJhbGciOiJIUzI1NiJ9/);
    expect(redactText('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig')).toMatch(/Bearer \[REDACTED\]/);
    expect(redactText('https://user:hunter2@db.example.com/x')).not.toContain('hunter2');
    expect(redactText('AIzaSyD-1234567890abcdefghijklmnop')).not.toContain('SyD-1234567890');
    expect(redactText('refresh_token=1//0gABCDEF123456')).not.toContain('1//0gABCDEF123456');
  });

  it('survives circular references and serialises redacted JSON records', () => {
    const circular: Record<string, unknown> = { name: 'root', access_token: 'at-secret' };
    circular.self = circular;
    expect(() => redact(circular)).not.toThrow();
    expect((redact(circular) as Record<string, unknown>).access_token).toBe('[REDACTED]');

    const lines: string[] = [];
    const logger = createLogger({ level: 'debug', scope: 'test', sink: (line) => lines.push(line) });
    logger.info('calling tool', { client_secret: 'nope', note: 'Bearer abcdefghijklmnop' });

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('nope');
    expect(lines[0]).not.toContain('abcdefghijklmnop');
    const record = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(record.client_secret).toBe('[REDACTED]');
    expect(record.scope).toBe('test');
    expect(record.msg).toBe('calling tool');
  });

  it('honours level thresholds and scoped children', () => {
    const lines: string[] = [];
    const logger = createLogger({ level: 'warn', sink: (line) => lines.push(line) });
    logger.debug('hidden');
    logger.info('hidden too');
    logger.warn('shown');
    logger.child('oauth').error('child-scope', { token: 'secret' });

    expect(lines).toHaveLength(2);
    const childRecord = JSON.parse(lines[1]!) as Record<string, unknown>;
    expect(childRecord.scope).toBe('hub:oauth');
    expect(childRecord.token).toBe('[REDACTED]');
  });

  it('never leaks a credential through serialize()', () => {
    const logger = createLogger({ level: 'error', sink: () => {} });
    const record = logger.serialize('error', 'token refresh failed', {
      client_secret: 'a-very-real-secret',
      headers: { authorization: 'Bearer topsecretvalue' },
    });
    expect(JSON.stringify(record)).not.toContain('a-very-real-secret');
    expect(JSON.stringify(record)).not.toContain('topsecretvalue');
  });
});

/* -------------------------------------------------------------------------- */
/* process.util.ts                                                            */
/* -------------------------------------------------------------------------- */

describe('core/process.util', () => {
  it('rejects invalid pids without spawning anything', async () => {
    await expect(killProcessTree(0)).resolves.toMatchObject({ ok: false, method: 'none' });
    await expect(killProcessTree(-5)).resolves.toMatchObject({ ok: false, method: 'none' });
    await expect(killProcessTree(Number.NaN)).resolves.toMatchObject({ ok: false, method: 'none' });
  });

  it('kills a whole spawned process tree with taskkill on win32', async () => {
    // A grandchild keeps its stdio open, so a naive child.kill() would leave it
    // running and this test would hang waiting for the pipe to close.
    const script = [
      "const { spawn } = require('node:child_process');",
      "const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });",
      'process.stdout.write(String(grandchild.pid) + "\\n");',
      'setInterval(() => {}, 1000);',
    ].join('\n');

    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
    const pid = child.pid;
    expect(pid).toBeTypeOf('number');

    const grandchildPid = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('grandchild pid not reported in time')), 15_000);
      child.stdout!.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8').trim();
        const match = /^(\d+)$/.exec(text);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });

    expect(isProcessAlive(pid!)).toBe(true);
    const result = await killProcessTree(pid!);

    expect(result.ok).toBe(true);
    if (process.platform === 'win32') expect(result.method).toBe('taskkill');

    // Both the direct child and its grandchild must be gone.
    await waitForExit(pid!);
    await waitForExit(grandchildPid);
    expect(isProcessAlive(pid!)).toBe(false);
    expect(isProcessAlive(grandchildPid)).toBe(false);
  });

  it('tracks and reaps children through the process reaper', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const pid = child.pid!;
    const reaper = createProcessReaper();

    reaper.track(pid);
    expect(reaper.list()).toContain(pid);
    reaper.untrack(pid);
    expect(reaper.list()).not.toContain(pid);

    reaper.track(pid);
    await reaper.killAll();
    expect(reaper.list()).toEqual([]);
    await waitForExit(pid);
    expect(isProcessAlive(pid)).toBe(false);

    reaper.dispose();
  });
});

async function waitForExit(pid: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`process ${pid} is still alive after ${timeoutMs}ms`);
}

/* -------------------------------------------------------------------------- */
/* Dual-port isolation                                                        */
/* -------------------------------------------------------------------------- */

describe('dual-port isolation', () => {
  let dir: string;
  let db: HubDatabase;
  let configStore: ConfigStore;
  let config: Awaited<ReturnType<ConfigStore['load']>>;

  beforeAll(async () => {
    dir = makeTempDir('apps');
    db = new HubDatabase({ dbPath: path.join(dir, 'hub.sqlite') });
    configStore = new ConfigStore({ configPath: path.join(dir, 'hub.config.json') });
    await configStore.ensureInitialized();
    config = await configStore.load();
  });

  afterAll(() => {
    db.close();
  });

  const env = parseEnv(withEnv({}));

  function apps() {
    const deps = { env, config, configStore, db, logger: silentLogger };
    return { gateway: createGatewayApp(deps), admin: createAdminApp(deps) };
  }

  it('exposes GET /health on both apps with distinct roles', async () => {
    const { gateway, admin } = apps();

    const gatewayHealth = await request(gateway).get('/health').expect(200);
    expect(gatewayHealth.body).toMatchObject({ status: 'ok', role: 'gateway', port: 3333, adminIsolation: 'enforced' });

    const adminHealth = await request(admin).get('/health').expect(200);
    expect(adminHealth.body).toMatchObject({ status: 'ok', role: 'admin', port: 3334, adminIsolation: 'local-only' });
    expect(adminHealth.body.tables).toHaveLength(TABLE_NAMES.length);
  });

  it('returns 404 for /api/admin/* on the gateway port', async () => {
    const { gateway } = apps();
    for (const pathName of ['/api/admin/overview', '/api/admin', '/api/admin/audit/logs']) {
      const res = await request(gateway).get(pathName);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'not_found' });
    }
  });

  it('blocks case/duplicate-slash bypass attempts on the gateway port', async () => {
    const { gateway } = apps();
    for (const pathName of ['/API/ADMIN/overview', '//api//admin//overview', '/api/admin/']) {
      const res = await request(gateway).get(pathName);
      expect(res.status).toBe(404);
    }
    expect(isGatewayPathAllowed('/API/Admin/Overview')).toBe(false);
    expect(isGatewayPathAllowed('/api/review/abc123')).toBe(true);
    expect(isGatewayPathAllowed('/review/abc123')).toBe(true);
    expect(isGatewayPathAllowed('/mcp')).toBe(true);
    expect(isGatewayPathAllowed('/.well-known/oauth-authorization-server')).toBe(true);
    expect(isGatewayPathAllowed('/oauth/token')).toBe(true);
    expect(isGatewayPathAllowed('/random')).toBe(false);
  });

  it('serves the admin namespace only on the admin app', async () => {
    const { admin } = apps();
    const res = await request(admin).get('/api/admin/overview');
      // Phase 5 implements the real admin namespace on the loopback app.
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(res.body.ports).toMatchObject({ gateway: 3333, admin: 3334 });

      // Unknown admin routes still answer with a structured 404.
      const missing = await request(admin).get('/api/admin/does-not-exist');
      expect(missing.status).toBe(404);
      expect(missing.body.error).toBe('not_found');
      expect(missing.body.message).toMatch(/no admin route/);
  });

  it('keeps the two app instances fully independent', async () => {
    const { gateway, admin } = apps();
    await request(admin).get('/health').expect(200);
    await request(gateway).get('/health').expect(200);

    // The gateway never exposes admin tables while the admin health does.
    const gatewayHealth = await request(gateway).get('/health').expect(200);
    expect(gatewayHealth.body.tables).toBeUndefined();
  });

  it('rejects a non-loopback admin bind on startHub()', async () => {
    await expect(
      startHub({
        env: parseEnv(withEnv({ ADMIN_PORT: '34567', GATEWAY_PORT: '34566' })),
        config,
        configStore,
        db,
        logger: silentLogger,
        adminHost: '0.0.0.0',
      }),
    ).rejects.toThrow(/must bind to loopback/);
  });
});

/* -------------------------------------------------------------------------- */
/* Live dual-port startup                                                     */
/* -------------------------------------------------------------------------- */

describe('startHub lifecycle', () => {
  let instance: HubInstance | undefined;
  let dir: string;

  afterEach(async () => {
    await instance?.stop();
    instance = undefined;
  });

  it('listens on both ports, isolates admin on the gateway, and stops cleanly', async () => {
    dir = makeTempDir('start');
    const env = parseEnv(
      withEnv({
        GATEWAY_PORT: '34801',
        ADMIN_PORT: '34802',
        DATA_DIR: dir,
        CONFIG_PATH: path.join(dir, 'hub.config.json'),
      }),
    );

    instance = await startHub({ env, logger: silentLogger });

    const gatewayPort = (instance.gatewayServer.address() as AddressInfo).port;
    const adminPort = (instance.adminServer.address() as AddressInfo).port;
    expect(gatewayPort).toBe(34801);
    expect(adminPort).toBe(34802);

    const gatewayHealth = await fetch(`${instance.gatewayUrl}/health`);
    expect(gatewayHealth.status).toBe(200);
    expect(await gatewayHealth.json()).toMatchObject({ role: 'gateway' });

    const adminHealth = await fetch(`${instance.adminUrl}/health`);
    expect(adminHealth.status).toBe(200);
    expect(await adminHealth.json()).toMatchObject({ role: 'admin' });

    const isolated = await fetch(`${instance.gatewayUrl}/api/admin/overview`);
    expect(isolated.status).toBe(404);

    // The config file must have been auto-initialised with the default coding mode.
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'hub.config.json'), 'utf8')) as { codingMode: string };
    expect(raw.codingMode).toBe('direct');

        const gatewayUrl = instance.gatewayUrl;
    await instance.stop();
    instance = undefined;

        // After stop() both listeners are closed.
        await expect(fetch(`${gatewayUrl}/health`)).rejects.toThrow();
  });

  it('rejects when the gateway port is already taken', async () => {
    dir = makeTempDir('conflict');
    const env = parseEnv(
      withEnv({
        GATEWAY_PORT: '34811',
        ADMIN_PORT: '34812',
        DATA_DIR: dir,
        CONFIG_PATH: path.join(dir, 'hub.config.json'),
      }),
    );

    const first = await startHub({ env, logger: silentLogger });
    try {
      await expect(startHub({ env, logger: silentLogger })).rejects.toThrow(/EADDRINUSE/);
    } finally {
      await first.stop();
    }
  });

    it('shuts down gracefully exactly once on SIGINT/SIGTERM', async () => {
      dir = makeTempDir('signals');
      const env = parseEnv(
        withEnv({
          GATEWAY_PORT: '34821',
          ADMIN_PORT: '34822',
          DATA_DIR: dir,
          CONFIG_PATH: path.join(dir, 'hub.config.json'),
        }),
      );

      instance = await startHub({ env, logger: silentLogger });
      const url = instance.gatewayUrl;

      let stopCount = 0;
      const fakeInstance = {
        stop: async () => {
          stopCount += 1;
          await instance!.stop();
        },
      };

      const exits: number[] = [];
      let resolveExited: (() => void) | undefined;
      const exited = new Promise<void>((resolve) => {
        resolveExited = resolve;
      });
      const listeners = new Map<'SIGINT' | 'SIGTERM', (signal: NodeJS.Signals) => void>();
      const controller = installShutdownHandlers(fakeInstance, {
        logger: silentLogger,
        forceExitAfterMs: 0,
        exit: (code) => {
          exits.push(code);
          resolveExited?.();
        },
        signals: {
          on: (event, listener) => {
            listeners.set(event, listener);
            return process;
          },
        },
      });

      expect(listeners.has('SIGINT')).toBe(true);
      expect(listeners.has('SIGTERM')).toBe(true);

      // Simulate the OS signal, then a second one that must be ignored.
      listeners.get('SIGINT')!('SIGINT');
      await controller.trigger('SIGTERM');
      await exited;

      expect(stopCount).toBe(1);
      expect(exits).toEqual([0]);
      expect(controller.isShuttingDown).toBe(true);

      await expect(fetch(`${url}/health`)).rejects.toThrow();
      instance = undefined;
    });

    it('exits with a failure code when shutdown throws', async () => {
      const exits: number[] = [];
      const controller = installShutdownHandlers(
        {
          stop: async () => {
            throw new Error('listener close failed');
          },
        },
        {
          logger: silentLogger,
          forceExitAfterMs: 0,
          exit: (code) => exits.push(code),
          signals: { on: () => process },
        },
      );

      await controller.trigger('SIGINT');
      expect(exits).toEqual([1]);
    });
});