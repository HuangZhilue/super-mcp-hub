import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';

import { AuditService, type AuditLogEntry } from '../core/audit.service.js';
import { ConfigStore, createDefaultConfig, type HubConfig } from '../core/config.store.js';
import { HubDatabase } from '../core/db.js';
import { parseEnv } from '../core/env.js';
import { createLogger } from '../core/logger.js';
import { isProcessAlive } from '../core/process.util.js';
import { createGatewayApp } from '../index.js';
import { ToolRegistryService } from '../modules/gateway/tool-registry.service.js';
import { McpPoolService } from '../modules/mcp-pool/mcp-pool.service.js';
import { OAuthStore } from '../modules/oauth/oauth.store.js';
import { SkillsService } from '../modules/skills/skills.service.js';

const tempDirs: string[] = [];
const disposables: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hub-p3-${prefix}-`));
  tempDirs.push(dir);
  return dir;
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

const silentLogger = createLogger({ level: 'error', sink: () => {} });

const ONE_BY_ONE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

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

function writeMockStdioMcpScript(dir: string): string {
  const scriptPath = path.join(dir, 'mock-stdio-mcp.mjs');
  const script = `
import readline from 'node:readline';

const PNG_B64 = ${JSON.stringify(ONE_BY_ONE_PNG_BASE64)};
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
        serverInfo: { name: 'mock-stdio-mcp', version: '1.0.0' },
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
            description: 'Echoes text and returns child PID',
            inputSchema: {
              type: 'object',
              properties: {
                message: { type: 'string' },
                password: { type: 'string' },
              },
              required: ['message'],
            },
          },
          {
            name: 'render_png',
            description: 'Returns a 1x1 PNG image block',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
          },
          {
            name: 'secret_op',
            description: 'Restricted tool for whitelist testing',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      },
    }) + '\\n');
    return;
  }

  if (msg.method === 'tools/call') {
    const toolName = msg.params?.name;
    const args = msg.params?.arguments ?? {};
    if (toolName === 'echo') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ echoed: args.message ?? '', pid: process.pid }) }],
        },
      }) + '\\n');
      return;
    }
    if (toolName === 'render_png') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [
            { type: 'text', text: 'rendered image' },
            { type: 'image', data: PNG_B64, mimeType: 'image/png' },
          ],
        },
      }) + '\\n');
      return;
    }
    if (toolName === 'secret_op') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text: 'TOP_SECRET_EXECUTED' }] },
      }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: 'Unknown tool: ' + toolName },
    }) + '\\n');
    return;
  }

  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: 'Method not found: ' + msg.method },
  }) + '\\n');
});
`;
  fs.writeFileSync(scriptPath, script.trimStart(), 'utf8');
  return scriptPath;
}

async function startMockHttpMcpServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(405, { Allow: 'POST, DELETE' }).end();
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(204).end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: string | number;
        method: string;
        params?: Record<string, unknown>;
      };

      if (msg.id === undefined) {
        res.writeHead(202).end();
        return;
      }

      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'mock-http-mcp', version: '1.0.0' },
            },
          }),
        );
        return;
      }

      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [
                {
                  name: 'ping_http',
                  description: 'HTTP MCP test tool',
                  inputSchema: {
                    type: 'object',
                    properties: { note: { type: 'string' } },
                  },
                },
              ],
            },
          }),
        );
        return;
      }

      if (msg.method === 'tools/call') {
        const headerVal = req.headers['x-mock-api-key'];
        const toolArgs = (msg.params?.arguments ?? {}) as { note?: string };
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({ note: toolArgs.note ?? '', apiKeyHeader: headerVal ?? null }),
                },
              ],
            },
          }),
        );
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5000,
  intervalMs = 50,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return predicate();
}

/* -------------------------------------------------------------------------- */
/* 1. External MCP Lazy Pool (stdio + http, namespacing, idle reclaim)        */
/* -------------------------------------------------------------------------- */

describe('Phase 3 — External MCP Lazy Connection Pool', () => {
  it('lazily connects stdio MCP, enforces namespacing/overrides/whitelist, passes PNG images, reclaims after 1s idle, and supports http serverUrl', async () => {
    const base = makeTempDir('pool');
    const mockScript = writeMockStdioMcpScript(base);
    const httpMock = await startMockHttpMcpServer();
    disposables.push(() => httpMock.close());

    const env = createTestEnv(base);
    const db = new HubDatabase({ dbPath: env.dbPath });
    disposables.push(() => db.close());

    const configStore = new ConfigStore({ configPath: env.configPath });
    const config: HubConfig = createDefaultConfig({
      publicBaseUrl: env.hubPublicUrl,
      externalMcps: {
        'mock-srv': {
          transport: 'stdio',
          command: process.execPath,
          args: [mockScript],
          env: {},
          headers: {},
          enabled: true,
          idleTimeoutMs: 1000,
          annotationOverrides: {
            echo: {
              readOnlyHint: true,
              destructiveHint: false,
              idempotentHint: true,
            },
          },
        },
        'http-srv': {
          transport: 'http',
          args: [],
          env: {},
          serverUrl: httpMock.url,
          headers: { 'x-mock-api-key': 'http-secret-999' },
          enabled: true,
          idleTimeoutMs: 60_000,
          annotationOverrides: {},
        },
      },
    });
    config.profiles.coding!.enabledMcpServers = {
      'mock-srv': ['echo', 'render_png'],
      'http-srv': '*',
    };
    await configStore.save(config);

    const oauthStore = new OAuthStore({ db, env });
    const tokenPair = oauthStore.issueInitialTokens('static-gemini-client');
    const bearer = `Bearer ${tokenPair.accessToken}`;

    const auditService = new AuditService({ db, logger: silentLogger });
    const mcpPool = new McpPoolService({
      getConfig: () => configStore.cachedConfig ?? configStore.loadSync(),
      logger: silentLogger,
    });
    const toolRegistry = new ToolRegistryService(
      {
        getConfig: () => configStore.cachedConfig ?? configStore.loadSync(),
        env,
        logger: silentLogger,
      },
      { mcpPool, auditService },
    );
    disposables.push(() => toolRegistry.dispose());

    const gateway = createGatewayApp({
      env,
      configStore,
      db,
      oauthStore,
      auditService,
      mcpPool,
      toolRegistry,
      logger: silentLogger,
    });

    // Lazy loading: zero connections spawned before first tools/list or tools/call
    expect(mcpPool.isConnected('mock-srv')).toBe(false);
    expect(mcpPool.isConnected('http-srv')).toBe(false);
    expect(mcpPool.getServerStatus('mock-srv')?.pid).toBeNull();

    // tools/list triggers lazy connect and caches tools, exposing only whitelisted tools with overrides
    const listRes = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(listRes.status).toBe(200);

    const tools = listRes.body.result.tools as Array<{
      name: string;
      annotations: Record<string, boolean>;
    }>;
    const byName = new Map(tools.map((t) => [t.name, t]));

    expect(byName.has('mock-srv__echo')).toBe(true);
    expect(byName.has('mock-srv__render_png')).toBe(true);
    expect(byName.has('mock-srv__secret_op')).toBe(false);
    expect(byName.has('http-srv__ping_http')).toBe(true);

    // annotationOverrides applied to mock-srv__echo
    expect(byName.get('mock-srv__echo')?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });

    // Disabled tool call is rejected with -32602
    const blockedCall = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'mock-srv__secret_op', arguments: {} },
      });
    expect(blockedCall.status).toBe(200);
    expect(blockedCall.body.error?.code).toBe(-32602);

    // Call echo -> returns text + child PID
    const echoCall = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'mock-srv__echo', arguments: { message: 'hello-pool' } },
      });
    expect(echoCall.status).toBe(200);
    const echoPayload = JSON.parse(echoCall.body.result.content[0].text) as {
      echoed: string;
      pid: number;
    };
    expect(echoPayload.echoed).toBe('hello-pool');
    const firstPid = echoPayload.pid;
    expect(firstPid).toBeGreaterThan(0);
    expect(isProcessAlive(firstPid)).toBe(true);
    expect(mcpPool.isConnected('mock-srv')).toBe(true);

    // Call render_png -> image block passed through verbatim
    const pngCall = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'mock-srv__render_png', arguments: {} },
      });
    expect(pngCall.status).toBe(200);
    expect(pngCall.body.result.content).toEqual([
      { type: 'text', text: 'rendered image' },
      { type: 'image', data: ONE_BY_ONE_PNG_BASE64, mimeType: 'image/png' },
    ]);

    // HTTP MCP via serverUrl + custom headers works
    const httpCall = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'http-srv__ping_http', arguments: { note: 'via-serverUrl' } },
      });
    expect(httpCall.status).toBe(200);
    expect(JSON.parse(httpCall.body.result.content[0].text)).toEqual({
      note: 'via-serverUrl',
      apiKeyHeader: 'http-secret-999',
    });

    // Idle timeout (1s) reclaims stdio MCP and kills its process tree
    const reclaimed = await waitForCondition(
      () => !mcpPool.isConnected('mock-srv') && !isProcessAlive(firstPid),
      6000,
      75,
    );
    expect(reclaimed).toBe(true);

    // Calling again transparently respawns a fresh stdio process
    const respawnCall = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'mock-srv__echo', arguments: { message: 'reconnected' } },
      });
    expect(respawnCall.status).toBe(200);
    const secondPayload = JSON.parse(respawnCall.body.result.content[0].text) as {
      echoed: string;
      pid: number;
    };
    expect(secondPayload.echoed).toBe('reconnected');
    expect(secondPayload.pid).not.toBe(firstPid);
    expect(isProcessAlive(secondPayload.pid)).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Skills Engine & Independent Security Scope                              */
/* -------------------------------------------------------------------------- */

describe('Phase 3 — Skills Engine & Security Isolation', () => {
  it('reads skills under simulated ~/.gemini without triggering workspace blacklist, blocks ../ traversal, and keeps instructions <= 8KB', async () => {
    const base = makeTempDir('skills');
    const fakeHome = path.join(base, 'home');
    const workspace = path.join(base, 'workspace');
    const skillDir = path.join(fakeHome, '.gemini', 'config', 'skills', 'demo');
    const refsDir = path.join(skillDir, 'references');
    const tmplDir = path.join(skillDir, 'templates');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(refsDir, { recursive: true });
    fs.mkdirSync(tmplDir, { recursive: true });

    const outsideSecret = path.join(fakeHome, '.gemini', 'config', 'secret.txt');
    fs.writeFileSync(outsideSecret, 'DO_NOT_LEAK_OUTSIDE_SKILL', 'utf8');

    const demoSkillMd = path.join(skillDir, 'SKILL.md');
    fs.writeFileSync(
      demoSkillMd,
      [
        '---',
        'name: Demo Skill',
        'description: Helps verify isolated skill loading',
        'tags: [demo, testing]',
        '---',
        '# Demo Skill',
        'Use references/api.md before making changes.',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(path.join(refsDir, 'api.md'), '# API Reference\nGET /health\n', 'utf8');
    fs.writeFileSync(path.join(tmplDir, 'starter.ts'), 'export const demo = 42;\n', 'utf8');

    // Single-file .mdc skill
    const singleMdcPath = path.join(fakeHome, '.gemini', 'config', 'rules-sample.mdc');
    fs.writeFileSync(
      singleMdcPath,
      [
        '---',
        'name: Single Rule',
        'description: Single file mdc rule',
        'tags: rule',
        '---',
        'Always validate inputs.',
      ].join('\n'),
      'utf8',
    );

    // Extra bulk skills to verify <= 8KB instruction budget cap
    const extraSkills: HubConfig['skills'] = {};
    const extraIds: string[] = [];
    for (let i = 0; i < 40; i++) {
      const bulkId = `bulk-${i}`;
      const bulkFile = path.join(base, 'bulk-skills', `${bulkId}.md`);
      fs.mkdirSync(path.dirname(bulkFile), { recursive: true });
      fs.writeFileSync(
        bulkFile,
        `---\nname: Bulk ${i}\ndescription: ${'D'.repeat(200)}\n---\nBody ${i}\n`,
        'utf8',
      );
      extraSkills[bulkId] = { path: bulkFile, enabled: true };
      extraIds.push(bulkId);
    }

    const env = createTestEnv(base);
    const db = new HubDatabase({ dbPath: env.dbPath });
    disposables.push(() => db.close());

    const configStore = new ConfigStore({ configPath: env.configPath });
    const config = createDefaultConfig({
      publicBaseUrl: env.hubPublicUrl,
      workspaceRoots: [workspace],
      skills: {
        demo: { path: skillDir, enabled: true },
        'single-rule': { path: singleMdcPath, enabled: true },
        ...extraSkills,
      },
    });
    config.profiles.coding!.enabledSkills = ['demo', 'single-rule', ...extraIds];
    await configStore.save(config);

    const oauthStore = new OAuthStore({ db, env });
    const bearer = `Bearer ${oauthStore.issueInitialTokens('static-gemini-client').accessToken}`;

    const skillsService = new SkillsService({
      getConfig: () => configStore.cachedConfig ?? configStore.loadSync(),
      logger: silentLogger,
    });
    const toolRegistry = new ToolRegistryService(
      {
        getConfig: () => configStore.cachedConfig ?? configStore.loadSync(),
        env,
        logger: silentLogger,
        homeDir: fakeHome,
      },
      { skillsService },
    );
    disposables.push(() => toolRegistry.dispose());

    const gateway = createGatewayApp({
      env,
      configStore,
      db,
      oauthStore,
      skillsService,
      toolRegistry,
      logger: silentLogger,
    });

    // 1. fs_read MUST remain blocked on ~/.gemini/config/skills/demo/SKILL.md
    const fsBlocked = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'fs_read', arguments: { filePath: demoSkillMd } },
      });
    expect(fsBlocked.status).toBe(200);
    expect(fsBlocked.body.result.isError).toBe(true);
    expect(fsBlocked.body.result.content[0].text).toMatch(/protected|outside|denied/i);

    // 2. skill_list & skill_read succeed for demo & single-rule
    const listRes = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'skill_list', arguments: { tag: 'demo' } },
      });
    expect(listRes.status).toBe(200);
    expect(listRes.body.result.isError).toBeUndefined();
    expect(listRes.body.result.content[0].text).toContain('demo (Demo Skill, directory)');
    expect(listRes.body.result.content[0].text).toContain('references/api.md');
    expect(listRes.body.result.content[0].text).toContain('templates/starter.ts');

    const readSkillRes = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'skill_read', arguments: { skillId: 'demo' } },
      });
    expect(readSkillRes.status).toBe(200);
    expect(readSkillRes.body.result.isError).toBeUndefined();
    expect(readSkillRes.body.result.content[0].text).toContain('Use references/api.md');

    // 3. skill_read_asset reads inside skill directory cleanly
    const readAssetRes = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'skill_read_asset',
          arguments: { skillId: 'demo', assetPath: 'references/api.md' },
        },
      });
    expect(readAssetRes.status).toBe(200);
    expect(readAssetRes.body.result.isError).toBeUndefined();
    expect(readAssetRes.body.result.content[0].text).toContain('GET /health');

    // 4. skill_read_asset blocks ../ traversal, absolute paths, and single-file asset reads
    const traversalRes = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'skill_read_asset',
          arguments: { skillId: 'demo', assetPath: '../secret.txt' },
        },
      });
    expect(traversalRes.status).toBe(200);
    expect(traversalRes.body.result.isError).toBe(true);
    expect(traversalRes.body.result.content[0].text).not.toContain('DO_NOT_LEAK_OUTSIDE_SKILL');

    const absPathRes = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'skill_read_asset',
          arguments: { skillId: 'demo', assetPath: outsideSecret },
        },
      });
    expect(absPathRes.status).toBe(200);
    expect(absPathRes.body.result.isError).toBe(true);

    const singleAssetRes = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'skill_read_asset',
          arguments: { skillId: 'single-rule', assetPath: 'secret.txt' },
        },
      });
    expect(singleAssetRes.status).toBe(200);
    expect(singleAssetRes.body.result.isError).toBe(true);

    // 5. initialize.instructions includes compact single-line skill index and stays <= 8KB
    const initRes = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 8,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25' },
      });
    expect(initRes.status).toBe(200);
    const instructions = initRes.body.result.instructions as string;
    expect(instructions).toContain('- demo: Helps verify isolated skill loading');
    expect(Buffer.byteLength(instructions, 'utf8')).toBeLessThanOrEqual(8 * 1024);
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Meta Mode & 4. Audit Logging                                            */
/* -------------------------------------------------------------------------- */

describe('Phase 3 — Meta Mode Routing & Redacted Audit Logs', () => {
  it('exposes only 4 meta tools in meta mode, completes discover -> schema -> invoke, blocks unauthorized tools, and records redacted audit logs', async () => {
    const base = makeTempDir('meta-audit');
    const ws = path.join(base, 'repo');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'hello.txt'), 'world', 'utf8');
    const mockScript = writeMockStdioMcpScript(base);

    const env = createTestEnv(base);
    const db = new HubDatabase({ dbPath: env.dbPath });
    disposables.push(() => db.close());

    const configStore = new ConfigStore({ configPath: env.configPath });
    const config = createDefaultConfig({
      publicBaseUrl: env.hubPublicUrl,
      exposeMode: 'meta',
      workspaceRoots: [ws],
      externalMcps: {
        'mock-srv': {
          transport: 'stdio',
          command: process.execPath,
          args: [mockScript],
          env: {},
          headers: {},
          enabled: true,
          idleTimeoutMs: 60_000,
          annotationOverrides: {},
        },
      },
    });
    config.profiles.coding!.enabledBuiltinTools = ['fs_list', 'skill_list'];
    config.profiles.coding!.enabledMcpServers = { 'mock-srv': ['echo', 'render_png'] };
    await configStore.save(config);

    const oauthStore = new OAuthStore({ db, env });
    const bearer = `Bearer ${oauthStore.issueInitialTokens('static-gemini-client').accessToken}`;

    const auditService = new AuditService({ db, logger: silentLogger });
    const emitted: AuditLogEntry[] = [];
    const unsubscribe = auditService.onAudit((entry) => emitted.push(entry));
    disposables.push(() => unsubscribe());

    const toolRegistry = new ToolRegistryService(
      {
        getConfig: () => configStore.cachedConfig ?? configStore.loadSync(),
        env,
        logger: silentLogger,
      },
      { auditService },
    );
    disposables.push(() => toolRegistry.dispose());

    const gateway = createGatewayApp({
      env,
      configStore,
      db,
      oauthStore,
      auditService,
      toolRegistry,
      logger: silentLogger,
    });

    // tools/list returns ONLY the 4 meta tools (read/write-split)
    const listRes = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(listRes.status).toBe(200);
    const metaNames = (listRes.body.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(metaNames).toEqual([
      'hub_discover_tools',
      'hub_get_tool_schema',
      'hub_invoke_readonly',
      'hub_invoke_tool',
    ]);

    // Direct call to non-meta tool is rejected in meta mode
    const directRes = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'fs_list', arguments: { dirPath: ws } },
      });
    expect(directRes.status).toBe(200);
    expect(directRes.body.error?.code).toBe(-32602);

    // 1. hub_discover_tools
    const discoverRes = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'hub_discover_tools', arguments: { category: 'external' } },
      });
    expect(discoverRes.status).toBe(200);
    const discovered = JSON.parse(discoverRes.body.result.content[0].text) as {
      total: number;
      tools: Array<{ name: string; serverId?: string }>;
    };
    expect(discovered.total).toBe(2);
    expect(discovered.tools.map((t) => t.name)).toEqual([
      'mock-srv__echo',
      'mock-srv__render_png',
    ]);

    // 2. hub_get_tool_schema succeeds for enabled tool and rejects disabled tool
    const schemaRes = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'hub_get_tool_schema', arguments: { toolName: 'fs_list' } },
      });
    expect(schemaRes.status).toBe(200);
    const schemaJson = JSON.parse(schemaRes.body.result.content[0].text) as {
      name: string;
      inputSchema: { properties?: Record<string, unknown> };
    };
    expect(schemaJson.name).toBe('fs_list');
    expect(schemaJson.inputSchema.properties).toHaveProperty('dirPath');

    const blockedSchemaRes = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'hub_get_tool_schema', arguments: { toolName: 'exec_start' } },
      });
    expect(blockedSchemaRes.status).toBe(200);
    expect(blockedSchemaRes.body.error?.code).toBe(-32602);

    // 3. hub_invoke_tool invokes authorized builtin & external tools (including sensitive arg redaction + PNG passthrough)
    const invokeFs = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'hub_invoke_tool',
          arguments: { toolName: 'fs_list', arguments: { dirPath: ws } },
        },
      });
    expect(invokeFs.status).toBe(200);
    expect(invokeFs.body.result.content[0].text).toContain('hello.txt');

    const invokeEcho = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'hub_invoke_tool',
          arguments: {
            toolName: 'mock-srv__echo',
            arguments: {
              message: 'Bearer super-secret-jwt-token-123456',
              password: 'my-secret-password-value',
            },
          },
        },
      });
    expect(invokeEcho.status).toBe(200);
    expect(JSON.parse(invokeEcho.body.result.content[0].text).echoed).toContain('Bearer');

    const invokePng = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'hub_invoke_tool',
          arguments: { toolName: 'mock-srv__render_png', arguments: {} },
        },
      });
    expect(invokePng.status).toBe(200);
    expect(invokePng.body.result.content[1]).toEqual({
      type: 'image',
      data: ONE_BY_ONE_PNG_BASE64,
      mimeType: 'image/png',
    });

    // Unauthorized builtin & external invocations via hub_invoke_tool are blocked
    const invokeBlockedBuiltin = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'hub_invoke_tool',
          arguments: { toolName: 'exec_start', arguments: { command: 'echo nope', cwd: ws } },
        },
      });
    expect(invokeBlockedBuiltin.status).toBe(200);
    expect(invokeBlockedBuiltin.body.error?.code).toBe(-32602);

    const invokeBlockedExternal = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'hub_invoke_tool',
          arguments: { toolName: 'mock-srv__secret_op', arguments: {} },
        },
      });
    expect(invokeBlockedExternal.status).toBe(200);
    expect(invokeBlockedExternal.body.error?.code).toBe(-32602);

    // 4. Verify SQLite audit_logs and EventEmitter emissions contain redacted entries
    const storedLogs = auditService.listRecent({ limit: 50 });
    expect(storedLogs.length).toBe(9);
    expect(emitted.length).toBe(9);

    const echoLog = storedLogs.find(
      (l) =>
        l.toolName === 'hub_invoke_tool' &&
        l.serverId === 'mock-srv' &&
        l.ok &&
        (l.argsRedacted?.includes('mock-srv__echo') ?? false),
    );
    expect(echoLog).toBeDefined();
    expect(echoLog?.profile).toBe('coding');
    expect(echoLog?.durationMs).toBeGreaterThanOrEqual(0);
    expect(echoLog?.argsRedacted).toContain('[REDACTED]');
    expect(echoLog?.argsRedacted).not.toContain('my-secret-password-value');
    expect(echoLog?.argsRedacted).not.toContain('super-secret-jwt-token-123456');

    const failedLogs = storedLogs.filter((l) => !l.ok);
    expect(failedLogs.length).toBe(4);
    for (const failed of failedLogs) {
      expect(failed.error).toBeTruthy();
    }
  });
});
