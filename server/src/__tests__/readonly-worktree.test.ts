import { execFileSync } from 'node:child_process';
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
import { ReviewService, REVIEW_TTL_MS } from '../modules/review/review.service.js';

const tempDirs: string[] = [];
const disposables: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hub-rw-${prefix}-`));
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

function createTestEnv(rootDir: string) {
  return parseEnv({
    NODE_ENV: 'test',
    HUB_PUBLIC_URL: 'https://mcp.example.com',
    GATEWAY_PORT: '3333',
    ADMIN_PORT: '3334',
    OAUTH_CLIENT_ID: 'static-gemini-client',
    OAUTH_CLIENT_SECRET: 'static-gemini-secret-xyz',
    HUB_MASTER_PASSWORD: 'master-password-0123456789',
    OAUTH_EXTRA_REDIRECT_PREFIXES: 'http://127.0.0.1:8976/',
    DATA_DIR: path.join(rootDir, 'data'),
    CONFIG_PATH: path.join(rootDir, 'config', 'hub.config.json'),
    LOG_LEVEL: 'error',
  });
}

function git(repo: string, args: string[]): string {
  return execFileSync('git', args, { cwd: repo, windowsHide: true, encoding: 'utf8' });
}

function initRepo(repo: string): void {
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init']);
  git(repo, ['checkout', '-B', 'main']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  git(repo, ['config', 'user.email', 'tester@example.com']);
  git(repo, ['config', 'user.name', 'Hub Tester']);
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const version = 1;\n', 'utf8');
  git(repo, ['add', 'app.ts']);
  git(repo, ['commit', '-m', 'chore: initial commit']);
}

function textOf(body: unknown): string {
  const content = (body as { result?: { content?: Array<{ type: string; text?: string }> } })?.result
    ?.content;
  return (content ?? []).map((c) => c.text ?? '').join('\n');
}

function buildHub(options: { root: string; config?: Partial<HubConfig> }) {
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

  const oauthStore = new OAuthStore({ db, env });
  const auditService = new AuditService({ db, logger: silentLogger });
  const reviewService = new ReviewService({
    db,
    env,
    getConfig: () => configStore.cachedConfig ?? configStore.loadSync(),
    logger: silentLogger,
    ttlMs: REVIEW_TTL_MS,
  });
  const mcpPool = new McpPoolService({
    getConfig: () => configStore.cachedConfig ?? configStore.loadSync(),
    logger: silentLogger,
  });
  const runtime: DevToolsRuntime = {
    getConfig: () => configStore.cachedConfig ?? configStore.loadSync(),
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
  };

  return {
    env,
    db,
    configStore,
    toolRegistry,
    gateway: createGatewayApp(deps),
    admin: createAdminApp(deps),
    bearer: () => `Bearer ${oauthStore.issueInitialTokens('static-gemini-client').accessToken}`,
  };
}

function mcpCall(
  gateway: ReturnType<typeof createGatewayApp>,
  bearer: string,
  id: number,
  method: string,
  params?: Record<string, unknown>,
) {
  return request(gateway)
    .post('/mcp')
    .set('Authorization', bearer)
    .set('Accept', 'application/json, text/event-stream')
    .send({ jsonrpc: '2.0', id, method, params });
}

describe('readOnlyMode safety lock & Git Worktree isolation/handoff', () => {
  it('hot-toggles readOnlyMode via Admin API and hard-blocks write tools in flat and meta modes', async () => {
    const root = makeTempDir('readonly');
    const workspace = path.join(root, 'ws');
    fs.mkdirSync(workspace, { recursive: true });
    const sampleFile = path.join(workspace, 'hello.txt');
    fs.writeFileSync(sampleFile, 'hello world\n', 'utf8');

    const hub = buildHub({
      root,
      config: { workspaceRoots: [workspace], exposeMode: 'flat', readOnlyMode: false },
    });
    const bearer = hub.bearer();

    // Turn ON readOnlyMode via dedicated endpoint
    const lockRes = await request(hub.admin)
      .put('/api/admin/read-only')
      .send({ readOnlyMode: true })
      .expect(200);
    expect(lockRes.body.readOnlyMode).toBe(true);

    // Overview and status expose readOnlyMode
    const overviewRes = await request(hub.admin).get('/api/admin/overview').expect(200);
    expect(overviewRes.body.config.readOnlyMode).toBe(true);

    // Flat mode: read-only tool succeeds
    const readRes = await mcpCall(hub.gateway, bearer, 1, 'tools/call', {
      name: 'fs_read',
      arguments: { filePath: sampleFile },
    }).expect(200);
    expect(readRes.body.result?.isError).not.toBe(true);
    expect(textOf(readRes.body)).toContain('hello world');

    // Flat mode: write tool is hard-blocked
    const blockedWrite = await mcpCall(hub.gateway, bearer, 2, 'tools/call', {
      name: 'fs_write_new',
      arguments: { filePath: path.join(workspace, 'blocked.txt'), content: 'nope' },
    }).expect(200);
    expect(blockedWrite.body.error?.message ?? textOf(blockedWrite.body)).toContain('read-only mode');
    expect(fs.existsSync(path.join(workspace, 'blocked.txt'))).toBe(false);

    // Switch to meta mode while still read-only
    await request(hub.admin)
      .put('/api/admin/expose-mode')
      .send({ exposeMode: 'meta' })
      .expect(200);

    const discoverRes = await mcpCall(hub.gateway, bearer, 3, 'tools/call', {
      name: 'hub_discover_tools',
      arguments: { category: 'builtin', query: 'fs_read' },
    }).expect(200);
    const discoverJson = JSON.parse(textOf(discoverRes.body));
    expect(discoverJson.readOnlyMode).toBe(true);

    const metaReadRes = await mcpCall(hub.gateway, bearer, 4, 'tools/call', {
      name: 'hub_invoke_readonly',
      arguments: { toolName: 'fs_read', arguments: { filePath: sampleFile } },
    }).expect(200);
    expect(metaReadRes.body.result?.isError).not.toBe(true);

    const metaWriteBlocked = await mcpCall(hub.gateway, bearer, 5, 'tools/call', {
      name: 'hub_invoke_tool',
      arguments: {
        toolName: 'fs_write_new',
        arguments: { filePath: path.join(workspace, 'blocked-meta.txt'), content: 'nope' },
      },
    }).expect(200);
    expect(metaWriteBlocked.body.error?.message ?? textOf(metaWriteBlocked.body)).toContain('read-only mode');

    // Unlock write mode -> write immediately succeeds
    await request(hub.admin)
      .put('/api/admin/read-only')
      .send({ readOnlyMode: false })
      .expect(200);

    const allowedWrite = await mcpCall(hub.gateway, bearer, 6, 'tools/call', {
      name: 'hub_invoke_tool',
      arguments: {
        toolName: 'fs_write_new',
        arguments: { filePath: path.join(workspace, 'allowed.txt'), content: 'ok' },
      },
    }).expect(200);
    expect(allowedWrite.body.result?.isError).not.toBe(true);
    expect(fs.readFileSync(path.join(workspace, 'allowed.txt'), 'utf8')).toBe('ok');
  });

  it('enforces requireIsolatedBranch on main and allows writes + Admin worktree handoff on wip/web-*', async () => {
    const root = makeTempDir('worktree');
    const repo = path.join(root, 'repo');
    initRepo(repo);

    const hub = buildHub({
      root,
      config: {
        workspaceRoots: [repo],
        exposeMode: 'flat',
        readOnlyMode: false,
        requireIsolatedBranch: true,
        allowedWriteBranchPrefixes: ['wip/web-'],
      },
    });
    const bearer = hub.bearer();

    // Direct edit on main is blocked when requireIsolatedBranch=true
    const editMainRes = await mcpCall(hub.gateway, bearer, 10, 'tools/call', {
      name: 'fs_edit',
      arguments: {
        filePath: path.join(repo, 'app.ts'),
        oldText: 'version = 1',
        newText: 'version = 2',
      },
    }).expect(200);
    expect(editMainRes.body.result?.isError).toBe(true);
    expect(textOf(editMainRes.body)).toContain('requireIsolatedBranch');

    // Create isolated worktree via Admin API
    const createWtRes = await request(hub.admin)
      .post('/api/admin/git/worktrees')
      .send({ repoPath: repo, branchName: 'wip/web-demo' })
      .expect(201);
    const worktreePath: string = createWtRes.body.worktree.path;
    expect(createWtRes.body.worktree.branch).toBe('wip/web-demo');
    expect(fs.existsSync(path.join(worktreePath, 'app.ts'))).toBe(true);

    // List worktrees shows both main and wip/web-demo
    const listWtRes = await request(hub.admin)
      .get('/api/admin/git/worktrees')
      .query({ repoPath: repo })
      .expect(200);
    expect(listWtRes.body.worktrees.length).toBeGreaterThanOrEqual(2);

    // Editing inside isolated wip/web-demo worktree succeeds
    const editWtRes = await mcpCall(hub.gateway, bearer, 11, 'tools/call', {
      name: 'fs_edit',
      arguments: {
        filePath: path.join(worktreePath, 'app.ts'),
        oldText: 'version = 1',
        newText: 'version = 2',
      },
    }).expect(200);
    expect(editWtRes.body.result?.isError).not.toBe(true);

    // Admin git diff reports the change
    const diffRes = await request(hub.admin)
      .get('/api/admin/git/diff')
      .query({ repoPath: worktreePath })
      .expect(200);
    expect(diffRes.body.branch).toBe('wip/web-demo');
    expect(diffRes.body.dirty).toBe(true);
    expect(diffRes.body.diff).toContain('version = 2');

    // Admin git rollback discards uncommitted edit
    const rollbackRes = await request(hub.admin)
      .post('/api/admin/git/rollback')
      .send({ repoPath: worktreePath, targetRef: 'HEAD' })
      .expect(200);
    expect(rollbackRes.body.branch).toBe('wip/web-demo');
    expect(fs.readFileSync(path.join(worktreePath, 'app.ts'), 'utf8')).toContain('version = 1');

    // Re-apply edit, commit on wip/web-demo, then merge into main via Admin API
    await mcpCall(hub.gateway, bearer, 12, 'tools/call', {
      name: 'fs_edit',
      arguments: {
        filePath: path.join(worktreePath, 'app.ts'),
        oldText: 'version = 1',
        newText: 'version = 3',
      },
    }).expect(200);

    const commitRes = await mcpCall(hub.gateway, bearer, 13, 'tools/call', {
      name: 'git_commit',
      arguments: { repoPath: worktreePath, message: 'feat: bump version to 3' },
    }).expect(200);
    expect(commitRes.body.result?.isError).not.toBe(true);

    const mergeRes = await request(hub.admin)
      .post('/api/admin/git/merge')
      .send({ repoPath: repo, sourceBranch: 'wip/web-demo' })
      .expect(200);
    expect(mergeRes.body.currentBranch).toBe('main');
    expect(mergeRes.body.mergedBranch).toBe('wip/web-demo');
    expect(fs.readFileSync(path.join(repo, 'app.ts'), 'utf8')).toContain('version = 3');

    // Outside-workspace guard on Admin git API
    await request(hub.admin)
      .get('/api/admin/git/worktrees')
      .query({ repoPath: os.tmpdir() })
      .expect(403);
  });

  it('maintains dual-port isolation: Gateway (3333) rejects new /api/admin/* endpoints with 404', async () => {
    const root = makeTempDir('isolation');
    const hub = buildHub({ root });

    await request(hub.gateway).put('/api/admin/read-only').send({ readOnlyMode: true }).expect(404);
    await request(hub.gateway).get('/api/admin/git/worktrees').query({ repoPath: root }).expect(404);
    await request(hub.gateway).post('/api/admin/git/worktrees').send({}).expect(404);
    await request(hub.gateway).get('/api/admin/git/diff').query({ repoPath: root }).expect(404);
    await request(hub.gateway).post('/api/admin/git/merge').send({}).expect(404);
    await request(hub.gateway).post('/api/admin/git/rollback').send({}).expect(404);
  });
});
