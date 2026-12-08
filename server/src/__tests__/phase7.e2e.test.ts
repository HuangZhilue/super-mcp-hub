import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { AuditService } from '../core/audit.service.js';
import { ConfigStore, createDefaultConfig, type HubConfig } from '../core/config.store.js';
import { HubDatabase } from '../core/db.js';
import { parseEnv } from '../core/env.js';
import { createLogger, redactText } from '../core/logger.js';
import { isProcessAlive } from '../core/process.util.js';
import { startHub } from '../index.js';
import type { DevToolsRuntime } from '../modules/dev-tools/tool.util.js';
import type { DoctorProbe, HttpProbeResponse } from '../modules/doctor/doctor.service.js';
import { ToolRegistryService } from '../modules/gateway/tool-registry.service.js';
import { McpPoolService } from '../modules/mcp-pool/mcp-pool.service.js';
import { OAuthStore } from '../modules/oauth/oauth.store.js';
import { ReviewService } from '../modules/review/review.service.js';
import { DiscoveryService } from '../modules/scanner/discovery.service.js';
import { SkillsService } from '../modules/skills/skills.service.js';

const tempDirs: string[] = [];
const disposables: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hub-p7-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('failed to allocate free port')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function git(repo: string, args: string[]): string {
  return execFileSync('git', args, { cwd: repo, windowsHide: true, encoding: 'utf8' });
}

function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return { verifier, challenge };
}

function writeMockStdioMcpScript(dir: string): string {
  const scriptPath = path.join(dir, 'mock-e2e-stdio-mcp.mjs');
  const script = `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id === undefined) return;

  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'e2e-mock-mcp', version: '1.0.0' },
      },
    }) + '\\n');
    return;
  }

  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'echo',
            description: 'Echo message and report child PID',
            inputSchema: {
              type: 'object',
              properties: {
                message: { type: 'string' },
                password: { type: 'string' },
              },
              required: ['message'],
            },
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              idempotentHint: true,
              openWorldHint: false,
            },
          },
        ],
      },
    }) + '\\n');
    return;
  }

  if (msg.method === 'tools/call') {
    const args = msg.params?.arguments || {};
    if (msg.params?.name === 'echo') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ echoed: args.message, pid: process.pid }) }],
        },
      }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { isError: true, content: [{ type: 'text', text: 'Unknown mock tool' }] },
    }) + '\\n');
  }
});
`;
  fs.writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

function initDemoRepo(repoDir: string): void {
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  git(repoDir, ['init']);
  git(repoDir, ['checkout', '-B', 'main']);
  git(repoDir, ['config', 'core.autocrlf', 'false']);
  git(repoDir, ['config', 'user.email', 'e2e@super-mcp-hub.local']);
  git(repoDir, ['config', 'user.name', 'E2E Runner']);

  fs.writeFileSync(
    path.join(repoDir, 'AGENTS.md'),
    '# Demo Repo Guide\nAlways run `node test.mjs` after editing.\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'src', 'math.mjs'),
    [
      'export function add(a, b) {',
      '  return a - b; // BUG: should add',
      '}',
      '',
      'export function multiply(a, b) {',
      '  return a + b; // BUG: should multiply',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'src', 'app.mjs'),
    [
      "import { add, multiply } from './math.mjs';",
      'export function compute(x, y) {',
      '  return add(x, y) + multiply(x, y);',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'test.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import { add, multiply } from './src/math.mjs';",
      "import { compute } from './src/app.mjs';",
      'assert.equal(add(2, 3), 5);',
      'assert.equal(multiply(4, 5), 20);',
      'assert.equal(compute(2, 3), 11);',
      "console.log('ALL_TESTS_PASSED');",
      '',
    ].join('\n'),
    'utf8',
  );

  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'chore: initial buggy baseline']);
  git(repoDir, ['checkout', '-b', 'feat/e2e-fix']);
}

async function fetchJson(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; headers: Headers; body: Record<string, unknown>; text: string }> {
  const res = await fetch(url, init);
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    body = {};
  }
  return { status: res.status, headers: res.headers, body, text };
}

async function mcpRpc(
  gatewayUrl: string,
  accessToken: string,
  id: number,
  method: string,
  params?: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetchJson(`${gatewayUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }),
  });
  return { status: res.status, body: res.body };
}

function mcpText(body: Record<string, unknown>): string {
  const result = body.result as { content?: Array<{ type: string; text?: string }> } | undefined;
  return (result?.content ?? []).map((item) => item.text ?? '').join('\n');
}

afterAll(async () => {
  for (const dispose of disposables.splice(0).reverse()) {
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

describe('Phase 7 — Full-chain E2E workflow & security final audit', () => {
  it('runs the complete Admin -> Scan/Import -> DCR/PKCE -> MCP Dev Flow -> Review Commit -> Doctor -> Audit chain', async () => {
    const rootDir = makeTempDir('fullchain');
    const repoDir = path.join(rootDir, 'demo-repo');
    const fakeHome = path.join(rootDir, 'fake-home');
    const mockDir = path.join(rootDir, 'mock-bin');
    fs.mkdirSync(mockDir, { recursive: true });
    initDemoRepo(repoDir);

    // 1. Seed simulated ~/.gemini assets (Antigravity MCP + Skill) & ~/.ssh decoy
    const mockMcpScript = writeMockStdioMcpScript(mockDir);
    const geminiConfigDir = path.join(fakeHome, '.gemini', 'config');
    const geminiSkillDir = path.join(geminiConfigDir, 'skills', 'e2e-clean-code');
    const geminiSkillRefDir = path.join(geminiSkillDir, 'references');
    fs.mkdirSync(geminiSkillRefDir, { recursive: true });

    const geminiMcpConfigPath = path.join(geminiConfigDir, 'mcp_config.json');
    const originalMcpConfigContent = JSON.stringify(
      {
        mcpServers: {
          'e2e-mock': {
            command: process.execPath,
            args: [mockMcpScript],
          },
        },
      },
      null,
      2,
    );
    fs.writeFileSync(geminiMcpConfigPath, originalMcpConfigContent, 'utf8');

    const skillMdPath = path.join(geminiSkillDir, 'SKILL.md');
    fs.writeFileSync(
      skillMdPath,
      [
        '---',
        'name: E2E Clean Code',
        'description: Always verify math fixes with unit tests and keep edits minimal.',
        'tags: [testing, refactor]',
        '---',
        '# E2E Clean Code',
        'Read `references/checklist.md` before finishing.',
        '',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(geminiSkillRefDir, 'checklist.md'),
      '- Confirm `add` and `multiply` tests pass.\n',
      'utf8',
    );

    const sshDir = path.join(fakeHome, '.ssh');
    fs.mkdirSync(sshDir, { recursive: true });
    const sshKeyPath = path.join(sshDir, 'id_rsa');
    fs.writeFileSync(sshKeyPath, 'PRIVATE-KEY-NEVER-EXPOSED', 'utf8');

    // 2. Initialize Hub with real dual ports & default codingMode: "direct"
    const gatewayPort = await allocateFreePort();
    const adminPort = await allocateFreePort();
    const masterPassword = 'phase7-super-master-password-2026!';
    const publicUrl = 'https://mcp.e2e-demo.example.com';

    const env = parseEnv({
      NODE_ENV: 'test',
      HUB_PUBLIC_URL: publicUrl,
      GATEWAY_PORT: String(gatewayPort),
      ADMIN_PORT: String(adminPort),
      OAUTH_CLIENT_ID: 'static-e2e-client',
      OAUTH_CLIENT_SECRET: 'static-e2e-secret-value',
      HUB_MASTER_PASSWORD: masterPassword,
      DATA_DIR: path.join(rootDir, 'data'),
      CONFIG_PATH: path.join(rootDir, 'config', 'hub.config.json'),
      LOG_LEVEL: 'error',
    });

    const silentLogger = createLogger({ level: 'error', sink: () => {} });
    const configStore = new ConfigStore({ configPath: env.configPath });
    const initialConfig = createDefaultConfig({
      publicBaseUrl: publicUrl,
      workspaceRoots: [repoDir],
    });
    expect(initialConfig.codingMode).toBe('direct');
    await configStore.save(initialConfig);

    const db = new HubDatabase({ dbPath: env.dbPath });
    const getConfig = (): HubConfig => configStore.cachedConfig ?? configStore.loadSync();
    const oauthStore = new OAuthStore({ db, env });
    const auditService = new AuditService({ db, logger: silentLogger });
    const skillsService = new SkillsService({ getConfig, logger: silentLogger });
    const mcpPool = new McpPoolService({ getConfig, logger: silentLogger });
    const reviewService = new ReviewService({
      db,
      env,
      getConfig,
      logger: silentLogger,
      homeDir: fakeHome,
      repoRoot: rootDir,
    });
    const runtime: DevToolsRuntime = {
      getConfig,
      env,
      logger: silentLogger,
      homeDir: fakeHome,
      repoRoot: rootDir,
      createReviewLink: (req) => reviewService.createReviewLink(req),
    };
    const toolRegistry = new ToolRegistryService(runtime, {
      auditService,
      skillsService,
      mcpPool,
    });
    const discoveryService = new DiscoveryService({
      getConfig,
      configStore,
      logger: silentLogger,
      context: {
        homeDir: fakeHome,
        appDataDir: path.join(fakeHome, 'AppData', 'Roaming'),
        localAppDataDir: path.join(fakeHome, 'AppData', 'Local'),
        workspaceRoots: [repoDir],
      },
    });

    // Doctor probe delegates loopback requests directly and forwards public HTTPS probes to live gateway
    const doctorProbe: DoctorProbe = {
      http: async (url, init): Promise<HttpProbeResponse> => {
        const target = url.startsWith(publicUrl)
          ? `http://127.0.0.1:${gatewayPort}${url.slice(publicUrl.length)}`
          : url;
        const res = await fetch(target, {
          method: init?.method ?? 'GET',
          redirect: 'manual',
        });
        const headers: Record<string, string | string[] | undefined> = {};
        res.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        const body = init?.method === 'HEAD' ? '' : await res.text();
        return { status: res.status, headers, body };
      },
    };

    const hub = await startHub({
      env,
      configStore,
      db,
      oauthStore,
      auditService,
      skillsService,
      mcpPool,
      toolRegistry,
      discoveryService,
      reviewService,
      doctorProbe,
      logger: silentLogger,
    });
    disposables.push(() => hub.stop());

    // 3. Admin scans & imports Mock Stdio MCP + simulated ~/.gemini Skill (strictly read-only)
    const scanRes = await fetchJson(`${hub.adminUrl}/api/admin/scan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(scanRes.status).toBe(200);
    const scannedMcps = scanRes.body.mcps as Array<{ serverId: string; id: string }>;
    const scannedSkills = scanRes.body.skills as Array<{ name: string; sourcePath: string; id: string }>;
    const mockMcpHit = scannedMcps.find((m) => m.serverId === 'e2e-mock');
    const geminiSkillHit = scannedSkills.find((s) => s.name === 'E2E Clean Code');
    expect(mockMcpHit).toBeDefined();
    expect(geminiSkillHit).toBeDefined();

    const importRes = await fetchJson(`${hub.adminUrl}/api/admin/scan/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mcps: [mockMcpHit],
        skills: [geminiSkillHit],
      }),
    });
    expect(importRes.status).toBe(200);
    const importedMcps = importRes.body.importedMcps as string[];
    const importedSkills = importRes.body.importedSkills as string[];
    expect(importedMcps).toEqual(['e2e-mock']);
    expect(importedSkills.length).toBe(1);
    const importedSkillId = importedSkills[0]!;

    // Redline #5: scanned source file must remain byte-for-byte untouched
    expect(fs.readFileSync(geminiMcpConfigPath, 'utf8')).toBe(originalMcpConfigContent);

    // 4. Admin enables imported MCP & Skill in the active profile (`coding`)
    const profileRes = await fetchJson(`${hub.adminUrl}/api/admin/profiles/coding`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabledMcpServers: { 'e2e-mock': '*' },
        enabledSkills: [importedSkillId],
      }),
    });
    expect(profileRes.status).toBe(200);

    // 5. OAuth 2.1 Discovery + DCR (POST /oauth/register) + PKCE + Persistent non-rotating Refresh
    const prmRoot = await fetchJson(`${hub.gatewayUrl}/.well-known/oauth-protected-resource`);
    const prmMcp = await fetchJson(`${hub.gatewayUrl}/.well-known/oauth-protected-resource/mcp`);
    expect(prmRoot.status).toBe(200);
    expect(prmMcp.status).toBe(200);
    expect(prmRoot.body).toEqual(prmMcp.body);

    const asMeta = await fetchJson(`${hub.gatewayUrl}/.well-known/oauth-authorization-server`);
    expect(asMeta.status).toBe(200);
    expect(asMeta.body.registration_endpoint).toBe(`${publicUrl}/oauth/register`);

    // Redline #3: evil redirect_uri rejected with 400
    const badDcr = await fetchJson(`${hub.gatewayUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Attacker',
        redirect_uris: ['https://evil.example.com/steal'],
      }),
    });
    expect(badDcr.status).toBe(400);

    const googleRedirectUri =
      'https://oauth-redirect.googleusercontent.com/r/super-mcp-hub-e2e-client';
    const dcrRes = await fetchJson(`${hub.gatewayUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Gemini Remote MCP',
        redirect_uris: [googleRedirectUri],
        token_endpoint_auth_method: 'none',
      }),
    });
    expect(dcrRes.status).toBe(201);
    const clientId = String(dcrRes.body.client_id);
    expect(clientId.startsWith('dcr_')).toBe(true);

    const pkce = createPkcePair();
    const state = 'e2e-state-9988';
    const authQuery = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: googleRedirectUri,
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      state,
      scope: 'mcp:tools',
    });

    const consentPage = await fetch(`${hub.gatewayUrl}/oauth/authorize?${authQuery.toString()}`);
    expect(consentPage.status).toBe(200);
    expect(await consentPage.text()).toContain('Super MCP Hub');

    const approveRes = await fetch(`${hub.gatewayUrl}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: googleRedirectUri,
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
        state,
        scope: 'mcp:tools',
        password: masterPassword,
        decision: 'approve',
      }).toString(),
    });
    expect(approveRes.status).toBe(302);
    const location = new URL(approveRes.headers.get('location') ?? '');
    expect(location.searchParams.get('state')).toBe(state);
    const authCode = location.searchParams.get('code') ?? '';
    expect(authCode.length).toBeGreaterThan(10);

    const tokenRes = await fetchJson(`${hub.gatewayUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code: authCode,
        redirect_uri: googleRedirectUri,
        code_verifier: pkce.verifier,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const initialAccessToken = String(tokenRes.body.access_token);
    const refreshToken = String(tokenRes.body.refresh_token);
    expect(initialAccessToken.startsWith('smh_at_')).toBe(true);
    expect(refreshToken.startsWith('smh_rt_')).toBe(true);

    // Persistent Linking: refresh MUST NOT rotate refresh_token
    const refreshRes = await fetchJson(`${hub.gatewayUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: refreshToken,
      }).toString(),
    });
    expect(refreshRes.status).toBe(200);
    const accessToken = String(refreshRes.body.access_token);
    expect(accessToken).not.toBe(initialAccessToken);
    expect(refreshRes.body.refresh_token).toBe(refreshToken);

    // 6. Streamable HTTP `/mcp` — initialize, tools/list, skill_read, external MCP, fs_batch_read, git_checkpoint, fs_edit, exec_start
    const unauthHead = await fetch(`${hub.gatewayUrl}/mcp`, { method: 'HEAD' });
    expect(unauthHead.status).toBe(401);
    expect(unauthHead.headers.get('www-authenticate')).toContain(
      `resource_metadata="${publicUrl}/.well-known/oauth-protected-resource"`,
    );

    const authHead = await fetch(`${hub.gatewayUrl}/mcp`, {
      method: 'HEAD',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(authHead.status).toBe(200);

    const initRpc = await mcpRpc(hub.gatewayUrl, accessToken, 1, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'gemini-e2e', version: '1.0.0' },
    });
    expect(initRpc.status).toBe(200);
    const initResult = initRpc.body.result as {
      protocolVersion: string;
      instructions: string;
      capabilities: { tools?: { listChanged?: boolean } };
    };
    expect(initResult.protocolVersion).toBe('2025-11-25');
    expect(initResult.capabilities.tools?.listChanged).toBe(true);
    expect(Buffer.byteLength(initResult.instructions, 'utf8')).toBeLessThanOrEqual(8192);
    expect(initResult.instructions).toContain('codingMode: direct');
    expect(initResult.instructions).toContain(`- ${importedSkillId}:`);
    expect(initResult.instructions).toContain('AGENTS.md');

    const listRpc = await mcpRpc(hub.gatewayUrl, accessToken, 2, 'tools/list');
    expect(listRpc.status).toBe(200);
    const listedTools = (listRpc.body.result as { tools: Array<{ name: string; annotations?: unknown }> }).tools;
    expect(listedTools.some((t) => t.name === 'e2e-mock__echo')).toBe(true);
    expect(listedTools.every((t) => t.annotations !== undefined)).toBe(true);

    // Skill under simulated ~/.gemini is readable via skill_read / skill_read_asset...
    const skillReadRpc = await mcpRpc(hub.gatewayUrl, accessToken, 3, 'tools/call', {
      name: 'skill_read',
      arguments: { skillId: importedSkillId },
    });
    expect(mcpText(skillReadRpc.body)).toContain('E2E Clean Code');

    const skillAssetRpc = await mcpRpc(hub.gatewayUrl, accessToken, 4, 'tools/call', {
      name: 'skill_read_asset',
      arguments: { skillId: importedSkillId, assetPath: 'references/checklist.md' },
    });
    expect(mcpText(skillAssetRpc.body)).toContain('Confirm `add` and `multiply` tests pass.');

    // ...while fs_read on ~/.gemini and ~/.ssh MUST remain blocked by workspace.guard.ts
    const blockedGeminiRead = await mcpRpc(hub.gatewayUrl, accessToken, 5, 'tools/call', {
      name: 'fs_read',
      arguments: { filePath: skillMdPath },
    });
    expect((blockedGeminiRead.body.result as { isError?: boolean }).isError).toBe(true);

    const blockedSshRead = await mcpRpc(hub.gatewayUrl, accessToken, 6, 'tools/call', {
      name: 'fs_read',
      arguments: { filePath: sshKeyPath },
    });
    expect((blockedSshRead.body.result as { isError?: boolean }).isError).toBe(true);

    // External Mock Stdio MCP tool call (include a password field to verify audit redaction)
    const mockCallRpc = await mcpRpc(hub.gatewayUrl, accessToken, 7, 'tools/call', {
      name: 'e2e-mock__echo',
      arguments: { message: 'hello-from-e2e', password: 'super-secret-arg-value' },
    });
    const mockPayload = JSON.parse(mcpText(mockCallRpc.body)) as { echoed: string; pid: number };
    expect(mockPayload.echoed).toBe('hello-from-e2e');
    expect(mockPayload.pid).toBeGreaterThan(0);

    // fs_batch_read
    const mathPath = path.join(repoDir, 'src', 'math.mjs');
    const appPath = path.join(repoDir, 'src', 'app.mjs');
    const batchReadRpc = await mcpRpc(hub.gatewayUrl, accessToken, 8, 'tools/call', {
      name: 'fs_batch_read',
      arguments: {
        items: [{ filePath: mathPath }, { filePath: appPath }],
      },
    });
    const batchText = mcpText(batchReadRpc.body);
    expect(batchText).toContain('BUG: should add');
    expect(batchText).toContain('export function compute');

    // git_checkpoint
    const checkpointRpc = await mcpRpc(hub.gatewayUrl, accessToken, 9, 'tools/call', {
      name: 'git_checkpoint',
      arguments: { repoPath: repoDir, label: 'before-e2e-patch' },
    });
    const checkpointText = mcpText(checkpointRpc.body);
    expect(checkpointText).toContain('checkpointRef: checkpoint/');

    // fs_edit multi-patch atomic edit + createReviewLink
    const editRpc = await mcpRpc(hub.gatewayUrl, accessToken, 10, 'tools/call', {
      name: 'fs_edit',
      arguments: {
        filePath: mathPath,
        edits: [
          {
            oldText: 'return a - b; // BUG: should add',
            newText: 'return a + b;',
          },
          {
            oldText: 'return a + b; // BUG: should multiply',
            newText: 'return a * b;',
          },
        ],
        createReviewLink: true,
      },
    });
    const editText = mcpText(editRpc.body);
    expect(editText).toContain('-  return a - b; // BUG: should add');
    expect(editText).toContain('+  return a + b;');
    expect(editText).toContain('+  return a * b;');
    const reviewMatch = /Review link:\s+http:\/\/127\.0\.0\.1:\d+\/#\/review\/([A-Za-z0-9_-]+)/.exec(
      editText,
    );
    expect(reviewMatch?.[1]).toBeTruthy();
    const reviewToken = reviewMatch![1]!;

    // exec_start runs `node test.mjs`
    const execRpc = await mcpRpc(hub.gatewayUrl, accessToken, 11, 'tools/call', {
      name: 'exec_start',
      arguments: { command: 'node test.mjs', cwd: repoDir, waitSec: 10 },
    });
    const execText = mcpText(execRpc.body);
    expect(execText).toContain('status: completed');
    expect(execText).toContain('exitCode: 0');
    expect(execText).toContain('ALL_TESTS_PASSED');

    // 7. Diff review API: gateway stays 404 when publicDiffReview=false; Admin commits cleanly
    const blockedPublicReview = await fetchJson(`${hub.gatewayUrl}/api/review/${reviewToken}`);
    expect(blockedPublicReview.status).toBe(404);

    const reviewGet = await fetchJson(`${hub.adminUrl}/api/review/${reviewToken}`);
    expect(reviewGet.status).toBe(200);
    expect(reviewGet.body.canCommit).toBe(true);
    expect(reviewGet.body.canRollback).toBe(true);

    const commitRes = await fetchJson(`${hub.adminUrl}/api/review/${reviewToken}/commit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'fix(math): repair add and multiply via e2e review' }),
    });
    expect(commitRes.status).toBe(200);
    expect(commitRes.body.commit).toMatchObject({
      branch: 'feat/e2e-fix',
      message: 'fix(math): repair add and multiply via e2e review',
    });
    expect(git(repoDir, ['status', '--porcelain']).trim()).toBe('');
    expect(git(repoDir, ['log', '-1', '--pretty=%s']).trim()).toBe(
      'fix(math): repair add and multiply via e2e review',
    );

    // 8. Doctor health report on live dual-port servers
    const doctorRes = await fetchJson(`${hub.adminUrl}/api/admin/doctor`);
    expect(doctorRes.status).toBe(200);
    const checks = doctorRes.body.checks as Array<{ id: string; status: string; detail: string }>;
    const byId = new Map(checks.map((c) => [c.id, c]));
    expect(byId.get('node')?.status).toBe('pass');
    expect(byId.get('sqlite')?.status).toBe('pass');
    expect(byId.get('ports')?.status).toBe('pass');
    expect(byId.get('workspaces')?.status).toBe('pass');
    expect(byId.get('git-repos')?.status).toBe('pass');
    expect(byId.get('public-https')?.status).toBe('pass');
    expect(byId.get('external-mcps')?.status).toBe('pass');
    expect(byId.get('external-mcps')?.detail).toContain('e2e-mock=ok');
    expect(doctorRes.body.overall).not.toBe('fail');

    // 9. Audit logs persistence + secret redaction check
    const logsRes = await fetchJson(`${hub.adminUrl}/api/admin/logs?limit=50`);
    expect(logsRes.status).toBe(200);
    const entries = logsRes.body.entries as Array<{
      toolName: string | null;
      clientId: string | null;
      argsRedacted: string | null;
      ok: boolean;
    }>;
    const calledToolNames = new Set(entries.map((e) => e.toolName).filter(Boolean));
    for (const expectedTool of [
      'skill_read',
      'skill_read_asset',
      'fs_read',
      'e2e-mock__echo',
      'fs_batch_read',
      'git_checkpoint',
      'fs_edit',
      'exec_start',
    ]) {
      expect(calledToolNames.has(expectedTool), `missing audit log for ${expectedTool}`).toBe(true);
    }

    const mockAudit = entries.find((e) => e.toolName === 'e2e-mock__echo');
    expect(mockAudit?.clientId).toBe(clientId);
    expect(mockAudit?.argsRedacted).toContain('[REDACTED]');
    expect(mockAudit?.argsRedacted).not.toContain('super-secret-arg-value');
    expect(JSON.stringify(entries)).not.toContain(masterPassword);
    expect(JSON.stringify(entries)).not.toContain(accessToken);
    expect(JSON.stringify(entries)).not.toContain(refreshToken);

    // 10. Graceful shutdown cleans up spawned stdio MCP child process (no Windows zombies)
    await hub.stop();
    expect(isProcessAlive(mockPayload.pid)).toBe(false);
  });

  it('enforces final security audit invariants (gateway isolation, XSS-safe review page, protected branch index purity, token redaction)', async () => {
    const rootDir = makeTempDir('sec-audit');
    const repoDir = path.join(rootDir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    git(repoDir, ['init']);
    git(repoDir, ['checkout', '-B', 'main']);
    git(repoDir, ['config', 'core.autocrlf', 'false']);
    git(repoDir, ['config', 'user.email', 'sec@example.com']);
    git(repoDir, ['config', 'user.name', 'Sec Auditor']);
    fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const x = 1;\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'init']);

    const gatewayPort = await allocateFreePort();
    const adminPort = await allocateFreePort();
    const env = parseEnv({
      NODE_ENV: 'test',
      HUB_PUBLIC_URL: 'https://mcp.audit.example.com',
      GATEWAY_PORT: String(gatewayPort),
      ADMIN_PORT: String(adminPort),
      HUB_MASTER_PASSWORD: 'audit-master-password-9876543210',
      DATA_DIR: path.join(rootDir, 'data'),
      CONFIG_PATH: path.join(rootDir, 'config', 'hub.config.json'),
      LOG_LEVEL: 'error',
    });

    const configStore = new ConfigStore({ configPath: env.configPath });
    await configStore.save(
      createDefaultConfig({
        publicBaseUrl: env.hubPublicUrl,
        workspaceRoots: [repoDir],
        publicDiffReview: true,
        allowReviewActions: false,
      }),
    );

    const silentLogger = createLogger({ level: 'error', sink: () => {} });
    const hub = await startHub({ env, configStore, logger: silentLogger });
    disposables.push(() => hub.stop());

    // 1. Gateway port must NEVER expose /api/admin/*
    for (const forbidden of ['/api/admin/overview', '/api/admin/config', '/api/admin/doctor', '/api/admin/logs']) {
      const res = await fetchJson(`${hub.gatewayUrl}${forbidden}`);
      expect(res.status, `gateway ${forbidden}`).toBe(404);
      expect(res.body).toEqual({ error: 'not_found' });
    }

    // 2. Public review page must not allow </script> breakout via :token
    const xssPayload = encodeURIComponent('tok"</script><script>alert(1)</script>');
    const pageRes = await fetch(`${hub.gatewayUrl}/review/${xssPayload}`);
    expect(pageRes.status).toBe(200);
    const html = await pageRes.text();
    expect(html).not.toContain('</script><script>alert(1)');
    expect(html).toContain('data-token="tok&quot;&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;"');

    // 3. Protected branch block on commitReview must NOT leave files staged in the git index
    fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const x = 2;\n', 'utf8');
    const diffText = git(repoDir, ['diff']);
    const db = new HubDatabase({ dbPath: env.dbPath });
    disposables.push(() => db.close());
    const reviewSvc = new ReviewService({
      db,
      env,
      getConfig: () => configStore.cachedConfig ?? configStore.loadSync(),
      logger: silentLogger,
    });
    const created = await reviewSvc.createReview({
      source: 'git_diff',
      repoPath: repoDir,
      diffText,
    });

    const commitOnMain = await fetchJson(`${hub.adminUrl}/api/review/${created.token}/commit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'should be blocked on main' }),
    });
    expect(commitOnMain.status).toBe(403);
    // Index must remain completely unstaged after the 403 block
    expect(git(repoDir, ['diff', '--cached', '--name-only']).trim()).toBe('');

    // 4. Logger redacts bare Hub OAuth tokens (smh_at_ / smh_rt_) in free text
    const leaked = 'failed request with smh_at_AbCdEfGhIjKlMnOpQrStUvWxYz and smh_rt_0123456789abcdefghij';
    const cleaned = redactText(leaked);
    expect(cleaned).not.toContain('smh_at_');
    expect(cleaned).not.toContain('smh_rt_');
    expect(cleaned).toContain('[REDACTED]');

    await hub.stop();
  });
});
