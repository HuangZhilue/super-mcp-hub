import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';

import { AuditService } from '../core/audit.service.js';
import { ConfigStore, createDefaultConfig, type HubConfig } from '../core/config.store.js';
import { HubDatabase } from '../core/db.js';
import { parseEnv } from '../core/env.js';
import { createLogger } from '../core/logger.js';
import { createAdminApp, createGatewayApp } from '../index.js';
import type { DevToolsRuntime } from '../modules/dev-tools/tool.util.js';
import { ToolRegistryService } from '../modules/gateway/tool-registry.service.js';
import { McpPoolService } from '../modules/mcp-pool/mcp-pool.service.js';
import { OAuthStore } from '../modules/oauth/oauth.store.js';
import { ReviewService } from '../modules/review/review.service.js';

const tempDirs: string[] = [];
const disposables: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hub-p6-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  for (const dispose of disposables.splice(0)) {
    try {
      await dispose();
    } catch {
      /* best effort */
    }
  }
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort on Windows */
    }
  }
});

const silentLogger = createLogger({ level: 'error', sink: () => {} });
const MASTER_PASSWORD = 'master-password-0123456789';

function createTestEnv(rootDir: string) {
  return parseEnv({
    NODE_ENV: 'test',
    HUB_PUBLIC_URL: 'https://mcp.example.com',
    GATEWAY_PORT: '3333',
    ADMIN_PORT: '3334',
    OAUTH_CLIENT_ID: 'static-gemini-client',
    OAUTH_CLIENT_SECRET: 'static-gemini-secret-xyz',
    HUB_MASTER_PASSWORD: MASTER_PASSWORD,
    DATA_DIR: path.join(rootDir, 'data'),
    CONFIG_PATH: path.join(rootDir, 'config', 'hub.config.json'),
    LOG_LEVEL: 'error',
  });
}

function buildHub(options: {
  root: string;
  config?: Partial<HubConfig>;
  pickWorkspaceDirectory?: (purpose?: 'workspace' | 'scan') => Promise<string | null>;
}) {
  const env = createTestEnv(options.root);
  const db = new HubDatabase({ dbPath: env.dbPath });
  disposables.push(() => db.close());

  const configStore = new ConfigStore({ configPath: env.configPath });
  const config = createDefaultConfig({
    publicBaseUrl: env.hubPublicUrl,
    ...(options.config ?? {}),
  });
  fs.mkdirSync(path.dirname(env.configPath), { recursive: true });
  fs.writeFileSync(env.configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');

  const getConfig = (): HubConfig => configStore.cachedConfig ?? configStore.loadSync();
  const oauthStore = new OAuthStore({ db, env });
  const auditService = new AuditService({ db, logger: silentLogger });
  const reviewService = new ReviewService({ db, env, getConfig, logger: silentLogger });
  const mcpPool = new McpPoolService({ getConfig, logger: silentLogger });
  const runtime: DevToolsRuntime = {
    getConfig,
    env,
    logger: silentLogger,
    createReviewLink: (req) => reviewService.createReviewLink(req),
  };
  const toolRegistry = new ToolRegistryService(runtime, { mcpPool, auditService });
  disposables.push(() => toolRegistry.dispose());

  const deps = {
    env,
    configStore,
    db,
    oauthStore,
    auditService,
    mcpPool,
    toolRegistry,
    reviewService,
    logger: silentLogger,
    skipDoctorNetwork: true,
    // Deterministic lamps: gateway answers 200, admin is down.
    statusProbe: async (url: string) => (url.includes(':3333') ? 200 : null),
    ...(options.pickWorkspaceDirectory
      ? { pickWorkspaceDirectory: options.pickWorkspaceDirectory }
      : {}),
  };

  return {
    env,
    configStore,
    auditService,
    toolRegistry,
    gateway: createGatewayApp(deps),
    admin: createAdminApp(deps),
  };
}

describe('Phase 6 — console admin API surface', () => {
  it('exposes a status snapshot with live port lamps and profile list', async () => {
    const hub = buildHub({ root: makeTempDir('status') });
    const res = await request(hub.admin).get('/api/admin/status').expect(200);

    expect(res.body.ports).toMatchObject({ gateway: 3333, admin: 3334 });
        // Injected probe: gateway lamp up, admin lamp down (never a guessed value).
        expect(res.body.ports.gatewayStatus).toBe(200);
        expect(res.body.ports.adminStatus).toBeNull();
    expect(res.body.activeProfile).toBe('coding');
    expect(res.body.codingMode).toBe('direct');
    expect(res.body.effectiveCodingMode).toBe('direct');
    expect(res.body.exposeMode).toBe('flat');
    expect(res.body.profiles.map((p: { name: string }) => p.name)).toContain('coding');
    expect(res.body.today).toMatchObject({ toolCalls: 0 });
    expect(res.body.oauth).toMatchObject({ hasStaticClient: true });
  });

  it('returns the full built-in catalog including switched-off tools', async () => {
    const hub = buildHub({ root: makeTempDir('catalog') });
    const res = await request(hub.admin).get('/api/admin/catalog').expect(200);

    const available = new Set(
      (res.body.availableBuiltinTools as Array<{ name: string }>).map((tool) => tool.name),
    );
    // Disabled in the exposure matrix but still listed for the checkboxes.
    await hub.configStore.update((draft) => {
      draft.profiles.coding!.enabledBuiltinTools = ['fs_read'];
      return draft;
    });
    const after = await request(hub.admin).get('/api/admin/catalog').expect(200);
    expect(
      (after.body.availableBuiltinTools as Array<{ name: string }>).map((tool) => tool.name).sort(),
    ).toEqual([...available].sort());
    expect(after.body.tools.map((tool: { name: string }) => tool.name)).toEqual(['fs_read']);
    expect(after.body.effectiveCodingMode).toBe('direct');
  });

  it('clears a profile codingMode override with an explicit null', async () => {
    const hub = buildHub({ root: makeTempDir('codingmode') });
    await request(hub.admin)
      .put('/api/admin/profiles/coding')
      .send({ codingMode: 'handoff' })
      .expect(200);

    let config = (await request(hub.admin).get('/api/admin/config')).body.config;
    expect(config.profiles.coding.codingMode).toBe('handoff');

    await request(hub.admin)
      .put('/api/admin/profiles/coding')
      .send({ codingMode: null })
      .expect(200);

    config = (await request(hub.admin).get('/api/admin/config')).body.config;
    expect(config.profiles.coding.codingMode).toBeUndefined();

    const status = await request(hub.admin).get('/api/admin/status').expect(200);
    expect(status.body.effectiveCodingMode).toBe('direct');
  });

  it('opens the workspace picker on the admin API only and returns its selection', async () => {
    const selectedPath = 'D:\\Projects\\示例项目';
    const purposes: Array<'workspace' | 'scan' | undefined> = [];
    const hub = buildHub({
      root: makeTempDir('workspace-picker'),
      pickWorkspaceDirectory: async (purpose) => {
        purposes.push(purpose);
        return selectedPath;
      },
    });

    const picked = await request(hub.admin).post('/api/admin/workspace/pick').send({}).expect(200);
    expect(picked.body).toEqual({ path: selectedPath });
    const scanPicked = await request(hub.admin)
      .post('/api/admin/workspace/pick')
      .send({ purpose: 'scan' })
      .expect(200);
    expect(scanPicked.body).toEqual({ path: selectedPath });
    expect(purposes).toEqual([undefined, 'scan']);
    await request(hub.gateway).post('/api/admin/workspace/pick').send({}).expect(404);

    const cancelledHub = buildHub({
      root: makeTempDir('workspace-picker-cancel'),
      pickWorkspaceDirectory: async () => null,
    });
    const cancelled = await request(cancelledHub.admin)
      .post('/api/admin/workspace/pick')
      .send({})
      .expect(200);
    expect(cancelled.body).toEqual({ path: null });
  });

  it('persists custom scan directories through the admin API only', async () => {
    const hub = buildHub({ root: makeTempDir('custom-scan-paths') });
    const response = await request(hub.admin)
      .put('/api/admin/scan/paths')
      .send({ scanDirs: ['D:\\AI\\Configs', 'D:\\AI\\Configs'] })
      .expect(200);

    expect(response.body.customScanPaths.scanDirs).toEqual(['D:\\AI\\Configs']);
    const config = await request(hub.admin).get('/api/admin/config').expect(200);
    expect(config.body.config.customScanPaths.scanDirs).toEqual(['D:\\AI\\Configs']);
    await request(hub.gateway).put('/api/admin/scan/paths').send({ scanDirs: [] }).expect(404);
    await request(hub.admin).put('/api/admin/scan/paths').send({ scanDirs: [3] }).expect(400);
  });

  it('does not expose destructive audit-log deletion and preserves database history', async () => {
    const hub = buildHub({ root: makeTempDir('preserve-logs') });
    hub.auditService.record({ event: 'test.entry', ok: true });

    await request(hub.admin).delete('/api/admin/logs').expect(404);
    const history = await request(hub.admin).get('/api/admin/logs').expect(200);

    expect(history.body.entries).toHaveLength(1);
    expect(history.body.entries[0].event).toBe('test.entry');
  });

  it('tracks in-progress audit logs from start to finish in place with lifecycle stream events', async () => {
    const hub = buildHub({ root: makeTempDir('audit-lifecycle') });
    const streamEvents: Array<{ id?: number; status?: string; durationMs: number | null; ok: boolean }> = [];
    const completedEvents: Array<{ id?: number; status?: string }> = [];

    const unsubStream = hub.auditService.onAuditStream((entry) => {
      streamEvents.push({
        ...(entry.id !== undefined ? { id: entry.id } : {}),
        ...(entry.status !== undefined ? { status: entry.status } : {}),
        durationMs: entry.durationMs,
        ok: entry.ok,
      });
    });
    const unsubCompleted = hub.auditService.onAudit((entry) => {
      completedEvents.push({
        ...(entry.id !== undefined ? { id: entry.id } : {}),
        ...(entry.status !== undefined ? { status: entry.status } : {}),
      });
    });

    try {
      const started = hub.auditService.start({
        event: 'tools/call',
        toolName: 'exec_start',
        profile: 'coding',
        args: { command: 'npm test', token: 'secret-token' },
      });

      expect(started.id).toBeTypeOf('number');
      expect(started.status).toBe('running');
      expect(started.durationMs).toBeNull();
      expect(started.argsRedacted).toContain('[REDACTED]');
      expect(started.argsRedacted).not.toContain('secret-token');

      // While running, /api/admin/logs exposes the entry as running and onAudit has not fired yet.
      const midHistory = await request(hub.admin).get('/api/admin/logs').expect(200);
      expect(midHistory.body.now).toBeTypeOf('number');
      expect(midHistory.body.entries).toHaveLength(1);
      expect(midHistory.body.entries[0].id).toBe(started.id);
      expect(midHistory.body.entries[0].status).toBe('running');
      expect(completedEvents).toHaveLength(0);

      // Finalizing updates the exact same row in place and emits the completed entry.
      const finished = hub.auditService.finish(started, {
        ok: true,
        durationMs: 1234,
        resultSummary: 'done',
      });
      expect(finished.id).toBe(started.id);
      expect(finished.status).toBe('completed');
      expect(finished.durationMs).toBe(1234);

      const finalHistory = await request(hub.admin).get('/api/admin/logs').expect(200);
      expect(finalHistory.body.entries).toHaveLength(1);
      expect(finalHistory.body.entries[0].id).toBe(started.id);
      expect(finalHistory.body.entries[0].status).toBe('completed');
      expect(finalHistory.body.entries[0].durationMs).toBe(1234);
      expect(finalHistory.body.entries[0].resultSummary).toBe('done');

      expect(streamEvents).toEqual([
        { id: started.id, status: 'running', durationMs: null, ok: true },
        { id: started.id, status: 'completed', durationMs: 1234, ok: true },
      ]);
      expect(completedEvents).toEqual([{ id: started.id, status: 'completed' }]);
    } finally {
      unsubStream();
      unsubCompleted();
    }
  });

  it('keeps the gateway blind to every console endpoint', async () => {
    const hub = buildHub({ root: makeTempDir('isolation') });
    for (const pathName of [
      '/api/admin/status',
      '/api/admin/catalog',
      '/api/admin/mcps/demo/tools',
    ]) {
      const res = await request(hub.gateway).get(pathName);
      expect(res.status, `gateway GET ${pathName}`).toBe(404);
      expect(res.body).toEqual({ error: 'not_found' });
    }
  });

  it('reports a 404 for an unknown external MCP tool inventory', async () => {
    const hub = buildHub({ root: makeTempDir('mcptools') });
    const res = await request(hub.admin).get('/api/admin/mcps/nope/tools');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('not_found');
  });
});

describe('Phase 6 — admin console hosting', () => {
  /** Writes a minimal `web/dist` fixture so the static-hosting branch activates. */
  function seedWebDist(root: string): string {
    const distDir = path.join(root, 'web', 'dist');
    fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(distDir, 'index.html'),
      '<!doctype html><html><body><div id="app">console</div></body></html>',
      'utf8',
    );
    fs.writeFileSync(path.join(distDir, 'assets', 'index.js'), 'console.log("hub")\n', 'utf8');
    return distDir;
  }

  it('serves the SPA shell on / and deep links, but never shadows gateway namespaces', async () => {
    const root = makeTempDir('webhost');
    seedWebDist(root);
    const hub = buildHub({ root });

    for (const pathName of ['/', '/#/tools', '/tools', '/profiles/some/deep/link']) {
      const res = await request(hub.admin).get(pathName.split('#')[0]!);
      expect(res.status, `admin GET ${pathName}`).toBe(200);
      expect(res.headers['content-type']).toContain('text/html');
      expect(res.text).toContain('console');
    }

    // Gateway-owned namespaces must not be answered with the SPA shell.
    for (const pathName of [
      '/.well-known/oauth-authorization-server',
      '/oauth/register',
      '/mcp',
    ]) {
      const res = await request(hub.admin).get(pathName);
      expect(res.status, `admin GET ${pathName}`).toBe(404);
      expect(res.headers['content-type']).toContain('application/json');
    }

    // Hashed assets stay cacheable, index.html never is.
    const asset = await request(hub.admin).get('/assets/index.js').expect(200);
    expect(asset.headers['cache-control']).toContain('immutable');
    const shell = await request(hub.admin).get('/');
    expect(shell.headers['cache-control']).toBe('no-store');
  });
});