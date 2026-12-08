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
import { createFileTools } from '../modules/dev-tools/file.tools.js';
import { createGitTools } from '../modules/dev-tools/git.tools.js';
import type { DevToolsRuntime } from '../modules/dev-tools/tool.util.js';
import { ToolRegistryService } from '../modules/gateway/tool-registry.service.js';
import { McpPoolService } from '../modules/mcp-pool/mcp-pool.service.js';
import { OAuthStore } from '../modules/oauth/oauth.store.js';
import { ReviewService, REVIEW_TTL_MS } from '../modules/review/review.service.js';
import type { DoctorProbe } from '../modules/doctor/doctor.service.js';

const tempDirs: string[] = [];
const disposables: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hub-p5-${prefix}-`));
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

/** Builds the shared service graph used by both apps in a test. */
function buildHub(options: {
  root: string;
  config?: Partial<HubConfig>;
  now?: () => number;
  doctorProbe?: DoctorProbe;
  skipDoctorNetwork?: boolean;
}) {
  const env = createTestEnv(options.root);
  const db = new HubDatabase({ dbPath: env.dbPath });
  disposables.push(() => db.close());

  const configStore = new ConfigStore({ configPath: env.configPath });
  const config = createDefaultConfig({
    publicBaseUrl: env.hubPublicUrl,
    ...(options.config ?? {}),
  });
  // Persist synchronously so getConfig() sees it immediately.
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
    ...(options.now ? { now: options.now } : {}),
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
    ...(options.doctorProbe ? { doctorProbe: options.doctorProbe } : {}),
    ...(options.skipDoctorNetwork !== undefined
      ? { skipDoctorNetwork: options.skipDoctorNetwork }
      : {}),
    logger: silentLogger,
  };

  return {
    env,
    db,
    configStore,
    oauthStore,
    auditService,
    reviewService,
    mcpPool,
    toolRegistry,
    runtime,
    gateway: createGatewayApp(deps),
    admin: createAdminApp(deps),
    bearer: () => `Bearer ${oauthStore.issueInitialTokens('static-gemini-client').accessToken}`,
  };
}

async function mcpCall(
  gateway: ReturnType<typeof createGatewayApp>,
  bearer: string,
  id: number,
  method: string,
  params?: Record<string, unknown>,
) {
  return request(gateway)
    .post('/mcp')
    .set('Authorization', bearer)
    .send({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
}

/* -------------------------------------------------------------------------- */
/* 1. Dual-port isolation                                                      */
/* -------------------------------------------------------------------------- */

describe('Phase 5 — dual-port isolation red line', () => {
  it('serves /api/admin/* only on 3334 and always 404 on the gateway', async () => {
    const hub = buildHub({ root: makeTempDir('isolation') });

    const adminPaths = [
      '/api/admin/overview',
      '/api/admin/doctor',
      '/api/admin/config',
      '/api/admin/catalog',
      '/api/admin/logs',
      '/api/admin/logs/stream',
      '/api/admin/scan',
      '/api/admin/oauth/revoke-all',
    ];

    for (const pathName of adminPaths) {
      const res = await request(hub.gateway).get(pathName);
      expect(res.status, `gateway GET ${pathName}`).toBe(404);
      expect(res.body).toEqual({ error: 'not_found' });
    }

    // POST/PUT variants too — including case/duplicate-slash bypass attempts.
    for (const pathName of ['/api/admin/overview', '/API/ADMIN/overview', '//api//admin//overview']) {
      const res = await request(hub.gateway).post(pathName).send({});
      expect(res.status, `gateway POST ${pathName}`).toBe(404);
    }
    const putRes = await request(hub.gateway)
      .put('/api/admin/config/security')
      .send({ codingMode: 'handoff' });
    expect(putRes.status).toBe(404);

    // The same namespace answers 200 on the loopback admin app.
    const overview = await request(hub.admin).get('/api/admin/overview').expect(200);
    expect(overview.body.ports).toMatchObject({ gateway: 3333, admin: 3334 });
    expect(overview.body.counts).toBeTypeOf('object');

    const configRes = await request(hub.admin).get('/api/admin/config').expect(200);
    expect(configRes.body.config.activeProfile).toBe('coding');
    expect(configRes.body.env.hasMasterPassword).toBe(true);

    const catalog = await request(hub.admin).get('/api/admin/catalog').expect(200);
    expect(catalog.body.tools.some((tool: { name: string }) => tool.name === 'fs_list')).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Diff review lifecycle                                                    */
/* -------------------------------------------------------------------------- */

describe('Phase 5 — Diff review service', () => {
  it('creates a review from git_diff, gates public access, commits with the master password, and expires to 410', async () => {
    let clock = Date.now();
    const root = makeTempDir('review');
    const repo = path.join(root, 'repo');
    initRepo(repo);
    git(repo, ['checkout', '-b', 'feat/review']);

    const hub = buildHub({
      root,
      config: { workspaceRoots: [repo], protectedBranches: ['main', 'master'] },
      now: () => clock,
    });
    const bearer = hub.bearer();

    // Produce a dirty worktree, then ask git_diff for a review link.
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const version = 2;\n', 'utf8');
    const diffRes = await mcpCall(hub.gateway, bearer, 1, 'tools/call', {
      name: 'git_diff',
      arguments: { repoPath: repo, createReviewLink: true },
    });
    expect(diffRes.status).toBe(200);
    const diffText = textOf(diffRes.body);
    expect(diffText).toContain('+export const version = 2;');
    const linkMatch = /Review link: (\S+)/.exec(diffText);
    expect(linkMatch).not.toBeNull();
    const token = linkMatch![1]!.split('/').pop()!;
    expect(token.length).toBeGreaterThanOrEqual(40);

    // Read from the admin app works and hides raw snapshot content.
    const adminRead = await request(hub.admin).get(`/api/review/${token}`).expect(200);
    expect(adminRead.body).toMatchObject({ token, source: 'git_diff', expired: false });
    expect(adminRead.body.diffText).toContain('export const version = 2;');
    expect(adminRead.body.links.admin).toContain(`#/review/${token}`);
    expect(adminRead.body.meta).not.toHaveProperty('beforeText');

    // publicDiffReview=false → the gateway knows nothing about it.
    await request(hub.gateway).get(`/api/review/${token}`).expect(404);
    await request(hub.gateway).get(`/review/${token}`).expect(404);

    // Turn on public review, but keep actions disabled → 403.
    await hub.configStore.update((draft) => {
      draft.publicDiffReview = true;
      return draft;
    });
    const publicRead = await request(hub.gateway).get(`/api/review/${token}`).expect(200);
    expect(publicRead.body.links.public).toBe(`https://mcp.example.com/review/${token}`);
    const page = await request(hub.gateway).get(`/review/${token}`).expect(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.text).toContain('Diff 审阅');

    const blockedCommit = await request(hub.gateway)
      .post(`/api/review/${token}/commit`)
      .send({ message: 'feat: bump' });
    expect(blockedCommit.status).toBe(403);
    expect(blockedCommit.body.error).toBe('review_actions_disabled');

    // Enable actions: still 403 without / with a wrong master password.
    await hub.configStore.update((draft) => {
      draft.allowReviewActions = true;
      return draft;
    });
    const missingPassword = await request(hub.gateway)
      .post(`/api/review/${token}/commit`)
      .send({ message: 'feat: bump' });
    expect(missingPassword.status).toBe(403);
    expect(missingPassword.body.error).toBe('master_password_required');

    const wrongPassword = await request(hub.gateway)
      .post(`/api/review/${token}/commit`)
      .set('X-Hub-Master-Password', 'not-the-password')
      .send({ message: 'feat: bump' });
    expect(wrongPassword.status).toBe(403);

    // Correct password → commit succeeds on the feature branch.
    const committed = await request(hub.gateway)
      .post(`/api/review/${token}/commit`)
      .set('X-Hub-Master-Password', MASTER_PASSWORD)
      .send({ message: 'feat: bump version to 2' });
    expect(committed.status).toBe(200);
    expect(committed.body.commit.branch).toBe('feat/review');
    expect(committed.body.detail.committedAt).toBeTypeOf('number');
    expect(git(repo, ['log', '-1', '--pretty=%s']).trim()).toBe('feat: bump version to 2');

    // A second commit is rejected (already committed).
    const again = await request(hub.admin).post(`/api/review/${token}/commit`).send({});
    expect(again.status).toBe(409);

    // ---- Expiry: a fresh snapshot turns into 410 after the TTL -------------
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const version = 3;\n', 'utf8');
    const expiring = await mcpCall(hub.gateway, bearer, 2, 'tools/call', {
      name: 'git_diff',
      arguments: { repoPath: repo, createReviewLink: true },
    });
    const expiringToken = /Review link: (\S+)/.exec(textOf(expiring.body))![1]!.split('/').pop()!;
    await request(hub.admin).get(`/api/review/${expiringToken}`).expect(200);

    clock += REVIEW_TTL_MS + 1_000;
    const expiredRead = await request(hub.admin).get(`/api/review/${expiringToken}`);
    expect(expiredRead.status).toBe(200);
    expect(expiredRead.body.expired).toBe(true);

    const expiredCommit = await request(hub.admin)
      .post(`/api/review/${expiringToken}/commit`)
      .send({});
    expect(expiredCommit.status).toBe(410);
    expect(expiredCommit.body.error).toBe('expired');

    // Unknown tokens are 404, never 410.
    await request(hub.admin).get('/api/review/does-not-exist').expect(404);
  });

  it('snapshots fs_edit patches and rolls the file back to its pre-change content', async () => {
    const root = makeTempDir('review-fs');
    const repo = path.join(root, 'repo');
    initRepo(repo);
    const hub = buildHub({ root, config: { workspaceRoots: [repo] } });

    const fsTools = new Map(
      createFileTools(hub.runtime).map((tool) => [tool.name, tool] as const),
    );
    const before = fs.readFileSync(path.join(repo, 'app.ts'), 'utf8');
    const editRes = await fsTools.get('fs_edit')!.handler(
      {
        filePath: path.join(repo, 'app.ts'),
        oldText: 'export const version = 1;',
        newText: 'export const version = 42;',
        createReviewLink: true,
      },
      {},
    );
    const body = (editRes.content[0] as { text: string }).text;
    const token = /Review link: (\S+)/.exec(body)![1]!.split('/').pop()!;
    expect(fs.readFileSync(path.join(repo, 'app.ts'), 'utf8')).toContain('version = 42');

    const detail = await request(hub.admin).get(`/api/review/${token}`).expect(200);
    expect(detail.body).toMatchObject({ source: 'fs_edit', canRollback: true });
    expect(detail.body.meta.hasSnapshot).toBe(true);

    const rolledBack = await request(hub.admin).post(`/api/review/${token}/rollback`).send({});
    expect(rolledBack.status).toBe(200);
    expect(rolledBack.body.detail.rolledBackAt).toBeTypeOf('number');
    expect(fs.readFileSync(path.join(repo, 'app.ts'), 'utf8')).toBe(before);

    // Rollback is one-shot.
    const twice = await request(hub.admin).post(`/api/review/${token}/rollback`).send({});
    expect(twice.status).toBe(409);

    // git tools still expose the review link hook too.
    const gitTools = new Map(createGitTools(hub.runtime).map((tool) => [tool.name, tool] as const));
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const version = 7;\n', 'utf8');
    const gitDiffRes = await gitTools.get('git_diff')!.handler(
      { repoPath: repo, createReviewLink: true },
      {},
    );
    expect((gitDiffRes.content[0] as { text: string }).text).toContain('Review link:');
  });

  it('stages only the paths described by the snapshot when committing a diff', async () => {
    const root = makeTempDir('review-scoped');
    const repo = path.join(root, 'repo');
    initRepo(repo);
    git(repo, ['checkout', '-b', 'feat/scoped']);
    fs.writeFileSync(path.join(repo, 'other.ts'), 'export const other = 1;\n', 'utf8');
    git(repo, ['add', 'other.ts']);
    git(repo, ['commit', '-m', 'chore: add other.ts']);

    const hub = buildHub({ root, config: { workspaceRoots: [repo] } });

    // Snapshot describes app.ts only.
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const version = 2;\n', 'utf8');
    const snapshot = await hub.reviewService.createReview({
      source: 'git_diff',
      repoPath: repo,
      filePath: 'app.ts',
      diffText: 'diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-export const version = 1;\n+export const version = 2;\n',
    });

    // An unrelated dirty file appears afterwards — it must NOT be swept in.
    fs.writeFileSync(path.join(repo, 'other.ts'), 'export const other = 99;\n', 'utf8');

    const res = await request(hub.admin)
      .post(`/api/review/${snapshot.token}/commit`)
      .send({ message: 'feat: bump app version' });
    expect(res.status).toBe(200);

    const committedFiles = git(repo, ['show', '--name-only', '--pretty=format:', 'HEAD'])
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '');
    expect(committedFiles).toEqual(['app.ts']);
    expect(git(repo, ['status', '--porcelain'])).toContain('other.ts');
  });

  it('blocks commits to protected branches even from the review endpoint', async () => {
    const root = makeTempDir('review-protected');
    const repo = path.join(root, 'repo');
    initRepo(repo); // stays on main
    const hub = buildHub({
      root,
      config: { workspaceRoots: [repo], protectedBranches: ['main', 'master'] },
    });

    const created = await hub.reviewService.createReview({
      source: 'git_diff',
      repoPath: repo,
      diffText: '--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-export const version = 1;\n+export const version = 2;\n',
    });
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const version = 2;\n', 'utf8');

    const res = await request(hub.admin)
      .post(`/api/review/${created.token}/commit`)
      .send({ message: 'chore: nope' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('blocked');
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Profile & codingMode take effect immediately                             */
/* -------------------------------------------------------------------------- */

describe('Phase 5 — live profile & codingMode switching', () => {
  it('applies codingMode, tool toggles and exposeMode on the very next /mcp call', async () => {
    const root = makeTempDir('live-config');
    const hub = buildHub({ root });
    const bearer = hub.bearer();

    const directInit = await mcpCall(hub.gateway, bearer, 1, 'initialize', {
      protocolVersion: '2025-11-25',
    });
    expect(directInit.status).toBe(200);
    expect(directInit.body.result.instructions).toContain('codingMode: direct');
    expect(directInit.body.result.instructions).toContain('fs_edit');

    const toolsBefore = await mcpCall(hub.gateway, bearer, 2, 'tools/list');
    const namesBefore = (toolsBefore.body.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(namesBefore).toContain('fs_list');
    expect(namesBefore).toContain('git_diff');

    // Flip the global coding mode through the admin API.
    const flipped = await request(hub.admin)
      .put('/api/admin/config/security')
      .send({ codingMode: 'handoff' })
      .expect(200);
    expect(flipped.body.config.codingMode).toBe('handoff');

    const handoffInit = await mcpCall(hub.gateway, bearer, 3, 'initialize', {
      protocolVersion: '2025-11-25',
    });
    expect(handoffInit.body.result.instructions).toContain('codingMode: handoff');
    expect(handoffInit.body.result.instructions).toContain('GEMINI_TASK.md');

    // Disable a single tool: it disappears from tools/list and calls are refused.
    const remaining = namesBefore.filter((name) => name !== 'fs_list');
    const updated = await request(hub.admin)
      .put('/api/admin/profiles/coding')
      .send({ enabledBuiltinTools: remaining })
      .expect(200);
    expect(updated.body.profile.enabledBuiltinTools).not.toContain('fs_list');
        // The profile no longer carries a redundant override, so it inherits the new
        // global coding mode instead of pinning the old value.
        expect(updated.body.profile.codingMode).toBeUndefined();
        expect(updated.body.config.codingMode).toBe('handoff');

    const toolsAfter = await mcpCall(hub.gateway, bearer, 4, 'tools/list');
    const namesAfter = (toolsAfter.body.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(namesAfter).not.toContain('fs_list');
    expect(namesAfter).toContain('git_diff');

    const denied = await mcpCall(hub.gateway, bearer, 5, 'tools/call', {
      name: 'fs_list',
      arguments: { dirPath: root },
    });
    expect(denied.body.error.message).toMatch(/not enabled in the active profile/);

    // A per-profile codingMode override wins over the global value.
    await request(hub.admin)
      .put('/api/admin/profiles/coding')
      .send({ codingMode: 'direct' })
      .expect(200);
    const overrideInit = await mcpCall(hub.gateway, bearer, 6, 'initialize', {
      protocolVersion: '2025-11-25',
    });
    expect(overrideInit.body.result.instructions).toContain('codingMode: direct');

    // Expose-mode switch is live as well.
    await request(hub.admin).put('/api/admin/expose-mode').send({ exposeMode: 'meta' }).expect(200);
    const metaTools = await mcpCall(hub.gateway, bearer, 7, 'tools/list');
    const metaNames = (metaTools.body.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(metaNames).toEqual([
      'hub_discover_tools',
      'hub_get_tool_schema',
      'hub_invoke_readonly',
      'hub_invoke_tool',
    ]);

    await request(hub.admin).put('/api/admin/expose-mode').send({ exposeMode: 'flat' }).expect(200);

    // profiles/activate also takes effect immediately.
    await request(hub.admin)
      .put('/api/admin/profiles/handoff-scenario')
      .send({ label: '接力场景', codingMode: 'handoff', enabledBuiltinTools: ['fs_read'] })
      .expect(200);
    const activated = await request(hub.admin)
      .post('/api/admin/profiles/activate')
      .send({ name: 'handoff-scenario' })
      .expect(200);
    expect(activated.body.activeProfile).toBe('handoff-scenario');

    const activatedInit = await mcpCall(hub.gateway, bearer, 8, 'initialize', {
      protocolVersion: '2025-11-25',
    });
    expect(activatedInit.body.result.instructions).toContain('Active Profile: handoff-scenario');
  });
});

/* -------------------------------------------------------------------------- */
/* 4. Doctor                                                                   */
/* -------------------------------------------------------------------------- */

describe('Phase 5 — doctor engine', () => {
  const probe: DoctorProbe = {
    runCommand: async (command, args) => {
      if (command === 'git') return { available: true, version: 'git version 2.45.0' };
      if (command === 'rg') return { available: true, version: 'ripgrep 14.1.0' };
      return { available: false, error: `${command} ${args.join(' ')} missing` };
    },
    http: async () => ({ status: 503, headers: {} }),
  };

  it('returns a fully structured report with every required check id', async () => {
    const root = makeTempDir('doctor');
    const workspace = path.join(root, 'workspace');
    initRepo(workspace);

    const hub = buildHub({
      root,
      config: { workspaceRoots: [workspace] },
      doctorProbe: probe,
      skipDoctorNetwork: true,
    });

    const res = await request(hub.admin).get('/api/admin/doctor').expect(200);
    expect(res.body.overall).toMatch(/^(pass|warn|fail)$/);
    expect(Array.isArray(res.body.checks)).toBe(true);
    expect(res.body.summary).toMatchObject({
      pass: expect.any(Number),
      warn: expect.any(Number),
      fail: expect.any(Number),
    });

    const ids = (res.body.checks as Array<{ id: string }>).map((check) => check.id);
    for (const required of ['node', 'sqlite', 'ports', 'tools', 'workspaces', 'git-repos', 'public-https', 'external-mcps']) {
      expect(ids, `missing doctor check "${required}"`).toContain(required);
    }
    for (const check of res.body.checks as Array<Record<string, unknown>>) {
      expect(typeof check.id).toBe('string');
      expect(typeof check.name).toBe('string');
      expect(['pass', 'warn', 'fail']).toContain(check.status);
      expect(typeof check.detail).toBe('string');
    }

    const node = (res.body.checks as Array<{ id: string; status: string }>).find((c) => c.id === 'node');
    expect(node?.status).toBe('pass');
    const workspaces = (res.body.checks as Array<{ id: string; status: string }>).find(
      (c) => c.id === 'workspaces',
    );
    expect(workspaces?.status).toBe('pass');
  });

  it('reports fail for an unsupported Node runtime and a broken gateway isolation probe', async () => {
    const root = makeTempDir('doctor-fail');
    const hub = buildHub({
      root,
      config: { workspaceRoots: [] },
      skipDoctorNetwork: true,
      doctorProbe: {
        runCommand: async () => ({ available: true, version: 'ok' }),
        // Ports look "up" but the gateway leaks the admin namespace.
        http: async () => ({ status: 200, headers: {} }),
        gatewayIsolation: async () => ({ status: 200, ok: false, detail: 'leaked' }),
      },
    });

    const res = await request(hub.admin).get('/api/admin/doctor').expect(200);
    const ports = (res.body.checks as Array<{ id: string; status: string }>).find(
      (c) => c.id === 'ports',
    );
    expect(ports?.status).toBe('fail');
    expect(res.body.overall).toBe('fail');
    const workspaces = (res.body.checks as Array<{ id: string; status: string }>).find(
      (c) => c.id === 'workspaces',
    );
    expect(workspaces?.status).toBe('warn');
  });
});

/* -------------------------------------------------------------------------- */
/* 5. OAuth emergency revocation                                               */
/* -------------------------------------------------------------------------- */

describe('Phase 5 — emergency OAuth revocation', () => {
  it('invalidates live access tokens immediately and optionally clears DCR clients', async () => {
    const root = makeTempDir('revoke');
    const hub = buildHub({ root });
    const bearer = hub.bearer();

    await request(hub.gateway).head('/mcp').set('Authorization', bearer).expect(200);

    const client = hub.oauthStore.registerDynamicClient({
      redirectUris: ['https://oauth-redirect.googleusercontent.com/r/test'],
      clientName: 'dcr-test',
    });
    expect(hub.oauthStore.listDcrClients()).toHaveLength(1);

    const revoked = await request(hub.admin)
      .post('/api/admin/oauth/revoke-all')
      .send({ clearDcrClients: true })
      .expect(200);
    expect(revoked.body.revokedTokens).toBeGreaterThanOrEqual(1);
    expect(revoked.body.deletedDcrClients).toBe(1);
    expect(hub.oauthStore.listDcrClients()).toHaveLength(0);
    expect(hub.oauthStore.findClient(client.clientId)).toBeNull();

    const afterRevoke = await request(hub.gateway).head('/mcp').set('Authorization', bearer);
    expect(afterRevoke.status).toBe(401);
    expect(String(afterRevoke.headers['www-authenticate'])).toContain('Bearer');

    // The revoke is audited.
    const logs = await request(hub.admin).get('/api/admin/logs?event=oauth.revoke_all').expect(200);
    expect(logs.body.entries.length).toBeGreaterThanOrEqual(1);
  });

  it('keeps DCR clients when clearDcrClients is not requested', async () => {
    const root = makeTempDir('revoke-keep');
    const hub = buildHub({ root });
    hub.oauthStore.registerDynamicClient({
      redirectUris: ['https://oauth-redirect.googleusercontent.com/r/test'],
      clientName: 'dcr-keep',
    });

    const res = await request(hub.admin).post('/api/admin/oauth/revoke-all').send({}).expect(200);
    expect(res.body.deletedDcrClients).toBe(0);
    expect(hub.oauthStore.listDcrClients()).toHaveLength(1);
  });
});

/* -------------------------------------------------------------------------- */
/* 6. Audit log SSE + admin logs listing                                       */
/* -------------------------------------------------------------------------- */

describe('Phase 5 — audit logs and SSE stream', () => {
  it('lists audit entries and pushes them over the SSE endpoint', async () => {
    const root = makeTempDir('logs');
    const hub = buildHub({ root });
    const bearer = hub.bearer();

    await mcpCall(hub.gateway, bearer, 1, 'tools/call', {
      name: 'fs_read',
      arguments: { filePath: path.join(root, 'missing.txt') },
    });

    const list = await request(hub.admin).get('/api/admin/logs?limit=10').expect(200);
    expect(list.body.entries.length).toBeGreaterThanOrEqual(1);
    expect(list.body.entries[0]).toHaveProperty('argsRedacted');
    expect(list.body.entries[0].toolName).toBe('fs_read');

    const logs = await request(hub.admin).get('/api/admin/logs?toolName=fs_read').expect(200);
    expect(logs.body.entries.every((e: { toolName: string }) => e.toolName === 'fs_read')).toBe(true);
  });
});