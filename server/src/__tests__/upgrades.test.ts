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
import { createGatewayApp } from '../index.js';
import { assertInWorkspace, WorkspaceGuardError } from '../modules/dev-tools/workspace.guard.js';
import { ToolRegistryService } from '../modules/gateway/tool-registry.service.js';
import { McpPoolService } from '../modules/mcp-pool/mcp-pool.service.js';
import { OAuthStore } from '../modules/oauth/oauth.store.js';
import { DiscoveryService } from '../modules/scanner/discovery.service.js';
import { SkillsService } from '../modules/skills/skills.service.js';

const tempDirs: string[] = [];
const disposables: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hub-upg-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

const silentLogger = createLogger({ level: 'error', sink: () => {} });

function createTestEnv(rootDir: string) {
  return parseEnv({
    NODE_ENV: 'test',
    HUB_PUBLIC_URL: 'https://mcp.upgrade.example.com',
    GATEWAY_PORT: '3333',
    ADMIN_PORT: '3334',
    OAUTH_CLIENT_ID: 'static-upgrade-client',
    OAUTH_CLIENT_SECRET: 'static-upgrade-secret-123',
    HUB_MASTER_PASSWORD: 'upgrade-master-password-0123456789',
    DATA_DIR: path.join(rootDir, 'data'),
    CONFIG_PATH: path.join(rootDir, 'config', 'hub.config.json'),
    LOG_LEVEL: 'error',
  });
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, windowsHide: true });
  execFileSync('git', ['checkout', '-B', 'main'], { cwd: repoDir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'upg@example.com'], { cwd: repoDir, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Upgrade Test'], { cwd: repoDir, windowsHide: true });
}

function writeMockStdioMcp(dir: string): string {
  const scriptPath = path.join(dir, 'mock-rw-mcp.mjs');
  const script = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock-rw', version: '1.0.0' } },
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: {
        tools: [
          {
            name: 'read_info',
            description: 'Read info (missing upstream readOnlyHint)',
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: 'mutate_state',
            description: 'Mutate state',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: false, destructiveHint: true },
          },
        ],
      },
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { content: [{ type: 'text', text: 'called:' + msg.params?.name }] },
    }) + '\\n');
  }
});
`;
  fs.writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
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

/* -------------------------------------------------------------------------- */
/* 1. workspace_list + smart fs_list(".") + workspace.guard error hints       */
/* -------------------------------------------------------------------------- */

describe('Upgrade 1 — workspace_list, smart fs_list("."), and guard error hints', () => {
  it('lists workspace metadata via workspace_list and resolves fs_list(".") for single and multi workspaces', async () => {
    const root = makeTempDir('ws-tools');
    const env = createTestEnv(root);
    const repoA = path.join(root, 'repo-a');
    const plainB = path.join(root, 'plain-b');
    const missingC = path.join(root, 'does-not-exist');

    initGitRepo(repoA);
    fs.writeFileSync(path.join(repoA, 'AGENTS.md'), '# Repo A Guide\n', 'utf8');
    fs.writeFileSync(path.join(repoA, 'index.ts'), 'export const a = 1;\n', 'utf8');
    fs.mkdirSync(plainB, { recursive: true });
    fs.writeFileSync(path.join(plainB, 'GEMINI.md'), '# Plain B Guide\n', 'utf8');

    let currentConfig = createDefaultConfig({
      publicBaseUrl: env.hubPublicUrl,
      workspaceRoots: [repoA],
    });
    expect(currentConfig.profiles.coding?.enabledBuiltinTools).toContain('workspace_list');

    const registry = new ToolRegistryService({
      getConfig: () => currentConfig,
      env,
      logger: silentLogger,
    });
    disposables.push(() => registry.dispose());

    // 1. Single workspace: fs_list with ".", "", and omitted dirPath all list repoA's tree
    for (const args of [{ dirPath: '.' }, { dirPath: '' }, {}]) {
      const res = await registry.callTool('fs_list', args);
      expect(res.isError).not.toBe(true);
      const text = res.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(text).toContain('AGENTS.md');
      expect(text).toContain('index.ts');
    }

    // 2. Multi workspace: workspace_list reports exists, isGitRepo, AGENTS.md/GEMINI.md
    currentConfig = createDefaultConfig({
      publicBaseUrl: env.hubPublicUrl,
      workspaceRoots: [repoA, plainB, missingC],
    });

    const wsListRes = await registry.callTool('workspace_list', {});
    expect(wsListRes.isError).not.toBe(true);
    const wsPayload = JSON.parse(
      wsListRes.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'),
    ) as {
      total: number;
      workspaceRoots: Array<{
        path: string;
        exists: boolean;
        isGitRepo: boolean;
        hasAgentsMd: boolean;
        hasGeminiMd: boolean;
      }>;
    };
    expect(wsPayload.total).toBe(3);
    expect(wsPayload.workspaceRoots[0]).toMatchObject({
      path: repoA,
      exists: true,
      isGitRepo: true,
      hasAgentsMd: true,
      hasGeminiMd: false,
    });
    expect(wsPayload.workspaceRoots[1]).toMatchObject({
      path: plainB,
      exists: true,
      isGitRepo: false,
      hasAgentsMd: false,
      hasGeminiMd: true,
    });
    expect(wsPayload.workspaceRoots[2]).toMatchObject({
      path: missingC,
      exists: false,
      isGitRepo: false,
      hasAgentsMd: false,
      hasGeminiMd: false,
    });

    // Multi workspace: fs_list(".") returns the list of allowed roots without error
    const multiListRes = await registry.callTool('fs_list', { dirPath: '.' });
    expect(multiListRes.isError).not.toBe(true);
    const multiText = multiListRes.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(multiText).toContain(repoA);
    expect(multiText).toContain(plainB);
    expect(multiText).toContain(missingC);
  });

  it('includes Configured workspaceRoots on OUTSIDE_WORKSPACE errors without leaking sensitive blacklist paths', () => {
    const root = makeTempDir('guard-hint');
    const ws = path.join(root, 'my-project');
    const outside = path.join(root, 'other-folder', 'file.txt');
    const fakeHome = path.join(root, 'fake-home');
    const sshKey = path.join(fakeHome, '.ssh', 'id_rsa');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.mkdirSync(path.dirname(sshKey), { recursive: true });
    fs.writeFileSync(outside, 'hello', 'utf8');
    fs.writeFileSync(sshKey, 'secret', 'utf8');

    // Ordinary out-of-workspace error includes Configured workspaceRoots hint
    try {
      assertInWorkspace(outside, [ws], { homeDir: fakeHome, repoRoot: root });
      expect.unreachable('should have thrown OUTSIDE_WORKSPACE');
    } catch (err) {
      expect(err).toBeInstanceOf(WorkspaceGuardError);
      const guardErr = err as WorkspaceGuardError;
      expect(guardErr.code).toBe('OUTSIDE_WORKSPACE');
      expect(guardErr.message).toContain(`Configured workspaceRoots: [${ws}]`);
    }

    // Blacklisted credential path must NOT leak blacklisted directories or workspaceRoots
    try {
      assertInWorkspace(sshKey, [ws, fakeHome], { homeDir: fakeHome, repoRoot: root });
      expect.unreachable('should have thrown BLOCKED_SENSITIVE_PATH');
    } catch (err) {
      expect(err).toBeInstanceOf(WorkspaceGuardError);
      const guardErr = err as WorkspaceGuardError;
      expect(guardErr.code).toBe('BLOCKED_SENSITIVE_PATH');
      expect(guardErr.message).not.toContain('Configured workspaceRoots');
      expect(guardErr.message).not.toContain('.aws');
      expect(guardErr.message).not.toContain('.gnupg');
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 2. %USERPROFILE%\.agents + Windows Junction/mklink scanning & dedup        */
/* -------------------------------------------------------------------------- */

describe('Upgrade 2 — global .agents shared directory & Windows junction/symlink scanning + dedup', () => {
  it('scans ~/.agents, follows junctions safely, deduplicates across .gemini and .claude with sharedWith, and reads assets via SkillsService', async () => {
    const root = makeTempDir('shared-agents');
    const fakeHome = path.join(root, 'home');
    const env = createTestEnv(root);

    // 1. Seed ~/.agents/skills/shared-demo + nested skill + rule + AGENTS.md + mcp_config.json
    const sharedRoot = path.join(fakeHome, '.agents');
    const sharedSkillDir = path.join(sharedRoot, 'skills', 'shared-demo');
    const sharedSkillRefs = path.join(sharedSkillDir, 'references');
    fs.mkdirSync(sharedSkillRefs, { recursive: true });
    fs.writeFileSync(
      path.join(sharedSkillDir, 'SKILL.md'),
      [
        '---',
        'name: Shared Demo Skill',
        'description: Reusable workflow shared across multiple AI tools via mklink.',
        'tags: [shared, windows]',
        '---',
        '# Shared Demo Skill',
        'See `references/guide.md`.',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(sharedSkillRefs, 'guide.md'),
      'Reference content inside shared-demo skill.\n',
      'utf8',
    );

    // Nested subdirectory skill under ~/.agents/skills/frontend/nested-vue/SKILL.md
    const nestedSkillDir = path.join(sharedRoot, 'skills', 'frontend', 'nested-vue');
    fs.mkdirSync(nestedSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(nestedSkillDir, 'SKILL.md'),
      '---\nname: Nested Vue Skill\ndescription: Discovered in nested subdirectory.\n---\nBody\n',
      'utf8',
    );

    fs.mkdirSync(path.join(sharedRoot, 'rules'), { recursive: true });
    fs.writeFileSync(
      path.join(sharedRoot, 'rules', 'global-rules.md'),
      '# Global Rules\nKeep commits atomic.\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(sharedRoot, 'AGENTS.md'),
      '# Global Shared Agents Guide\nUse Super MCP Hub.\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(sharedRoot, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          'shared-memory': { command: 'npx', args: ['-y', '@example/memory-mcp'] },
        },
      }),
      'utf8',
    );

    // 2. Link shared-demo into ~/.gemini/skills/shared-demo and ~/.claude/skills/shared-demo using Windows Junction (no admin needed!)
    const geminiSkillsDir = path.join(fakeHome, '.gemini', 'skills');
    const claudeSkillsDir = path.join(fakeHome, '.claude', 'skills');
    fs.mkdirSync(geminiSkillsDir, { recursive: true });
    fs.mkdirSync(claudeSkillsDir, { recursive: true });

    const linkType: fs.symlink.Type = process.platform === 'win32' ? 'junction' : 'dir';
    const geminiLinkedSkill = path.join(geminiSkillsDir, 'shared-demo');
    const claudeLinkedSkill = path.join(claudeSkillsDir, 'shared-demo');
    fs.symlinkSync(sharedSkillDir, geminiLinkedSkill, linkType);
    fs.symlinkSync(sharedSkillDir, claudeLinkedSkill, linkType);

    // 3. Also seed a broken junction AND a circular directory junction to verify scanner resilience
    const doomedTarget = path.join(root, 'ephemeral-target');
    fs.mkdirSync(doomedTarget, { recursive: true });
    fs.symlinkSync(doomedTarget, path.join(geminiSkillsDir, 'broken-skill'), linkType);
    fs.rmSync(doomedTarget, { recursive: true, force: true });

    const loopContainer = path.join(sharedRoot, 'skills', 'loop-category');
    fs.mkdirSync(loopContainer, { recursive: true });
    fs.symlinkSync(path.join(sharedRoot, 'skills'), path.join(loopContainer, 'back-to-root'), linkType);

    // 4. Run DiscoveryService
    const configStore = new ConfigStore({ configPath: env.configPath });
    await configStore.save(createDefaultConfig({ publicBaseUrl: env.hubPublicUrl }));
    const getConfig = (): HubConfig => configStore.cachedConfig ?? configStore.loadSync();

    const discovery = new DiscoveryService({
      getConfig,
      configStore,
      logger: silentLogger,
      context: {
        homeDir: fakeHome,
        appDataDir: path.join(fakeHome, 'AppData', 'Roaming'),
        localAppDataDir: path.join(fakeHome, 'AppData', 'Local'),
        workspaceRoots: [],
      },
    });

    const scanResult = await discovery.discoverAssets();

    // shared-demo must appear EXACTLY ONCE, anchored to ~/.agents with sharedWith=['antigravity', 'claude']
    const sharedDemoHits = scanResult.skills.filter((s) => s.name === 'Shared Demo Skill');
    expect(sharedDemoHits).toHaveLength(1);
    const hit = sharedDemoHits[0]!;
    expect(hit.sourceApp).toBe('shared-agents');
    expect(hit.sourcePath).toBe(path.join(sharedSkillDir, 'SKILL.md'));
    expect(hit.sharedWith).toEqual(['antigravity', 'claude']);

    // Nested skill, rule, AGENTS.md, and MCP under ~/.agents are all discovered
    expect(scanResult.skills.some((s) => s.name === 'Nested Vue Skill' && s.sourceApp === 'shared-agents')).toBe(
      true,
    );
    expect(scanResult.skills.some((s) => s.kind === 'rule' && s.sourceApp === 'shared-agents')).toBe(true);
    expect(scanResult.skills.some((s) => s.kind === 'instructions' && s.sourceApp === 'shared-agents')).toBe(
      true,
    );
    expect(scanResult.mcps.some((m) => m.serverId === 'shared-memory' && m.sourceApp === 'shared-agents')).toBe(
      true,
    );

    // 5. Import shared-demo -> canonical real path saved, SkillsService reads SKILL.md + asset cleanly
    const imported = await discovery.importDiscoveredItems({
      selection: { skills: [hit] },
    });
    expect(imported.importedSkills).toHaveLength(1);
    const skillId = imported.importedSkills[0]!;
    expect(imported.config.skills[skillId]?.path).toBe(fs.realpathSync(sharedSkillDir));

    // Re-scanning marks it alreadyImported=true even across junction links
    const rescan = await discovery.discoverAssets();
    const rescanHit = rescan.skills.find((s) => s.name === 'Shared Demo Skill');
    expect(rescanHit?.alreadyImported).toBe(true);

    // Enable in profile & verify skill_read + skill_read_asset (and traversal guard)
    await configStore.update((draft) => {
      draft.profiles.coding!.enabledSkills = [skillId, 'junction-direct'];
      // Also test registering a junction path directly
      draft.skills['junction-direct'] = { path: geminiLinkedSkill, enabled: true };
      return draft;
    });

    const skillsService = new SkillsService({ getConfig, logger: silentLogger });
    for (const id of [skillId, 'junction-direct']) {
      const loaded = skillsService.readSkill(id);
      expect(loaded.name).toBe('Shared Demo Skill');
      expect(loaded.assets).toContain('references/guide.md');

      const asset = skillsService.readSkillAsset(id, 'references/guide.md');
      expect(asset.content).toContain('Reference content inside shared-demo skill.');

      expect(() => skillsService.readSkillAsset(id, '../../mcp_config.json')).toThrow(/outside/i);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Meta mode 4 read/write-split meta tools + inline schemas <= 8           */
/* -------------------------------------------------------------------------- */

describe('Upgrade 3 — Meta mode 4 read/write-split meta tools & inline schema discovery', () => {
  it('inlines inputSchema when <= 8 tools match, enforces read-only gating on hub_invoke_readonly, and preserves hub_invoke_tool', async () => {
    const root = makeTempDir('meta4');
    const ws = path.join(root, 'ws');
    const mockDir = path.join(root, 'mock');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(mockDir, { recursive: true });
    const targetFile = path.join(ws, 'demo.txt');
    fs.writeFileSync(targetFile, 'hello world\n', 'utf8');

    const mockScript = writeMockStdioMcp(mockDir);
    const env = createTestEnv(root);
    const db = new HubDatabase({ dbPath: env.dbPath });
    disposables.push(() => db.close());

    const config = createDefaultConfig({
      publicBaseUrl: env.hubPublicUrl,
      exposeMode: 'meta',
      workspaceRoots: [ws],
      externalMcps: {
        mockrw: {
          transport: 'stdio',
          command: process.execPath,
          args: [mockScript],
          env: {},
          headers: {},
          enabled: true,
          idleTimeoutMs: 60_000,
          annotationOverrides: {
            // Override read_info to readOnlyHint=true so hub_invoke_readonly permits it
            read_info: { readOnlyHint: true },
          },
        },
      },
    });
    config.profiles.coding!.enabledMcpServers = { mockrw: '*' };

    const oauthStore = new OAuthStore({ db, env });
    const auditService = new AuditService({ db, logger: silentLogger });
    const mcpPool = new McpPoolService({ getConfig: () => config, logger: silentLogger });
    const toolRegistry = new ToolRegistryService(
      { getConfig: () => config, env, logger: silentLogger },
      { auditService, mcpPool },
    );
    disposables.push(() => toolRegistry.dispose());

    const gateway = createGatewayApp({
      env,
      config,
      db,
      oauthStore,
      auditService,
      mcpPool,
      toolRegistry,
      logger: silentLogger,
    });

    const token = oauthStore.issueInitialTokens('static-upgrade-client');
    const bearer = `Bearer ${token.accessToken}`;

    // 1. initialize instructions mention hub_invoke_readonly and hub_invoke_tool
    const initRes = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } })
      .expect(200);
    expect(initRes.body.result.instructions).toContain('hub_invoke_readonly');
    expect(initRes.body.result.instructions).toContain('hub_invoke_tool');

    // 2. tools/list returns exactly the 4 meta tools with accurate readOnlyHint annotations
    const listRes = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
      .expect(200);
    const metaTools = listRes.body.result.tools as Array<{
      name: string;
      annotations: { readOnlyHint: boolean; destructiveHint: boolean };
    }>;
    expect(metaTools.map((t) => t.name)).toEqual([
      'hub_discover_tools',
      'hub_get_tool_schema',
      'hub_invoke_readonly',
      'hub_invoke_tool',
    ]);
    const readonlyMeta = metaTools.find((t) => t.name === 'hub_invoke_readonly');
    expect(readonlyMeta?.annotations.readOnlyHint).toBe(true);
    expect(readonlyMeta?.annotations.destructiveHint).toBe(false);

    // 3. hub_discover_tools with <= 8 matches includes inputSchema inline + workspaceRoots
    const discoverSmall = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'hub_discover_tools', arguments: { query: 'fs_' } },
      })
      .expect(200);
    const smallPayload = JSON.parse(discoverSmall.body.result.content[0].text as string) as {
      total: number;
      inlineSchemasIncluded: boolean;
      workspaceRoots: string[];
      tools: Array<{ name: string; readOnlyHint: boolean; inputSchema?: unknown }>;
    };
    expect(smallPayload.total).toBeLessThanOrEqual(8);
    expect(smallPayload.inlineSchemasIncluded).toBe(true);
    expect(smallPayload.workspaceRoots).toEqual([ws]);
    expect(smallPayload.tools.every((t) => typeof t.readOnlyHint === 'boolean' && t.inputSchema !== undefined)).toBe(
      true,
    );

    // 4. hub_discover_tools with includeSchema=false or > 8 matches omits inputSchema
    const discoverNoSchema = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'hub_discover_tools', arguments: { query: 'fs_', includeSchema: false } },
      })
      .expect(200);
    const noSchemaPayload = JSON.parse(discoverNoSchema.body.result.content[0].text as string) as {
      inlineSchemasIncluded: boolean;
      tools: Array<{ inputSchema?: unknown }>;
    };
    expect(noSchemaPayload.inlineSchemasIncluded).toBe(false);
    expect(noSchemaPayload.tools.every((t) => t.inputSchema === undefined)).toBe(true);

    const discoverAll = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'hub_discover_tools', arguments: {} },
      })
      .expect(200);
    const allPayload = JSON.parse(discoverAll.body.result.content[0].text as string) as {
      total: number;
      inlineSchemasIncluded: boolean;
      tools: Array<{ inputSchema?: unknown }>;
    };
    expect(allPayload.total).toBeGreaterThan(8);
    expect(allPayload.inlineSchemasIncluded).toBe(false);
    expect(allPayload.tools.every((t) => t.inputSchema === undefined)).toBe(true);

    // 5. hub_invoke_readonly executes read-only built-in & overridden external tool
    const roRead = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'hub_invoke_readonly', arguments: { toolName: 'fs_read', arguments: { filePath: targetFile } } },
      })
      .expect(200);
    expect(roRead.body.result.isError).not.toBe(true);
    expect(roRead.body.result.content[0].text).toContain('hello world');

    const roExternal = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'hub_invoke_readonly', arguments: { toolName: 'mockrw__read_info', arguments: {} } },
      })
      .expect(200);
    expect(roExternal.body.result.isError).not.toBe(true);
    expect(roExternal.body.result.content[0].text).toBe('called:read_info');

    // 6. hub_invoke_readonly hard-rejects write built-in (fs_edit) & non-readOnly external tool without side effects
    const roRejectEdit = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'hub_invoke_readonly',
          arguments: {
            toolName: 'fs_edit',
            arguments: { filePath: targetFile, oldText: 'hello', newText: 'HACKED' },
          },
        },
      })
      .expect(200);
    expect(roRejectEdit.body.result.isError).toBe(true);
    expect(roRejectEdit.body.result.content[0].text).toBe(
      'Tool "fs_edit" is not read-only; please call hub_invoke_tool instead.',
    );
    // File must remain completely untouched
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('hello world\n');

    const roRejectExternal = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'hub_invoke_readonly', arguments: { toolName: 'mockrw__mutate_state', arguments: {} } },
      })
      .expect(200);
    expect(roRejectExternal.body.result.isError).toBe(true);
    expect(roRejectExternal.body.result.content[0].text).toBe(
      'Tool "mockrw__mutate_state" is not read-only; please call hub_invoke_tool instead.',
    );

    // 7. hub_invoke_tool executes write tool cleanly (and remains compatible with read-only tools)
    const rwEdit = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'hub_invoke_tool',
          arguments: {
            toolName: 'fs_edit',
            arguments: { filePath: targetFile, oldText: 'hello', newText: 'updated' },
          },
        },
      })
      .expect(200);
    expect(rwEdit.body.result.isError).not.toBe(true);
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('updated world\n');
  });
});

/* -------------------------------------------------------------------------- */
/* 4. Gateway trust proxy ('loopback') for X-Forwarded-For client IP          */
/* -------------------------------------------------------------------------- */

describe('Upgrade 4 — Gateway trust proxy (loopback) real client IP extraction', () => {
  it('extracts client IP from X-Forwarded-For for audit logs and OAuth DCR rate limiting', async () => {
    const root = makeTempDir('trust-proxy');
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const env = createTestEnv(root);
    const db = new HubDatabase({ dbPath: env.dbPath });
    disposables.push(() => db.close());

    const config = createDefaultConfig({
      publicBaseUrl: env.hubPublicUrl,
      workspaceRoots: [ws],
    });
    const oauthStore = new OAuthStore({ db, env });
    const auditService = new AuditService({ db, logger: silentLogger });
    const toolRegistry = new ToolRegistryService(
      { getConfig: () => config, env, logger: silentLogger },
      { auditService },
    );
    disposables.push(() => toolRegistry.dispose());

    const gateway = createGatewayApp({
      env,
      config,
      db,
      oauthStore,
      auditService,
      toolRegistry,
      logger: silentLogger,
    });

    const token = oauthStore.issueInitialTokens('static-upgrade-client');

    // Simulate VPS OpenResty -> FRPS -> local FRPC (127.0.0.1) carrying X-Forwarded-For
    const res = await request(gateway)
      .post('/mcp')
      .set('Authorization', `Bearer ${token.accessToken}`)
      .set('X-Forwarded-For', '203.0.113.77, 127.0.0.1')
      .send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'workspace_list', arguments: {} },
      })
      .expect(200);
    expect(res.body.result.isError).not.toBe(true);

    const logs = auditService.listRecent({ limit: 5 });
    expect(logs[0]?.toolName).toBe('workspace_list');
    expect(logs[0]?.ip).toBe('203.0.113.77');

    // Verify OAuth DCR rate limiter tracks per-forwarded IP instead of collapsing onto 127.0.0.1
    const googleCb = 'https://oauth-redirect.googleusercontent.com/r/proxy-test';
    for (let i = 0; i < 20; i++) {
      await request(gateway)
        .post('/oauth/register')
        .set('X-Forwarded-For', '198.51.100.10')
        .send({ client_name: `c-${i}`, redirect_uris: [googleCb] })
        .expect(201);
    }
    // 21st request from same forwarded IP is rate-limited (429)
    await request(gateway)
      .post('/oauth/register')
      .set('X-Forwarded-For', '198.51.100.10')
      .send({ client_name: 'c-over', redirect_uris: [googleCb] })
      .expect(429);

    // Different forwarded IP is NOT blocked by 198.51.100.10's bucket
    await request(gateway)
      .post('/oauth/register')
      .set('X-Forwarded-For', '198.51.100.11')
      .send({ client_name: 'c-other', redirect_uris: [googleCb] })
      .expect(201);
  });
});
