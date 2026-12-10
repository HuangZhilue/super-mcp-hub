import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { ConfigStore, createDefaultConfig, type HubConfig } from '../core/config.store.js';
import { parseEnv } from '../core/env.js';
import { createLogger } from '../core/logger.js';
import { DiscoveryService } from '../modules/scanner/discovery.service.js';
import { AntigravityAdapter } from '../modules/scanner/adapters/antigravity.adapter.js';
import { VscodeCopilotAdapter } from '../modules/scanner/adapters/vscode-copilot.adapter.js';
import { HermesAdapter } from '../modules/scanner/adapters/hermes.adapter.js';
import { ClaudeCursorAdapter } from '../modules/scanner/adapters/claude-cursor.adapter.js';
import { CustomAdapter } from '../modules/scanner/adapters/custom.adapter.js';
import type { ScannerContext } from '../modules/scanner/scanner.types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hub-p4-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort on Windows */
    }
  }
});

const silentLogger = createLogger({ level: 'error', sink: () => {} });

function writeFile(filePath: string, content: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function writeJson(filePath: string, value: unknown): string {
  return writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

interface Fixture {
  base: string;
  home: string;
  appData: string;
  localAppData: string;
  workspace: string;
  context: ScannerContext;
}

/**
 * Builds a virtual multi-tool profile tree: Antigravity (incl. a plugin bundle
 * with `serverUrl`), VS Code (`servers` + `${input:token}`), Copilot CLI
 * (`mcpServers`), Hermes (YAML `mcp_servers`), Claude/Cursor (`.mdc`) and one
 * deliberately corrupted JSON file.
 */
function buildFixture(): Fixture {
  const base = makeTempDir('scanner');
  const home = path.join(base, 'home');
  const appData = path.join(base, 'appdata');
  const localAppData = path.join(base, 'localappdata');
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });

  /* --------------------------- Antigravity -------------------------------- */
  writeJson(path.join(home, '.gemini', 'config', 'mcp_config.json'), {
    mcpServers: {
      'antigravity-stdio': {
        command: 'npx',
        args: ['-y', '@antigravity/files'],
        env: { ANTIGRAVITY_MODE: 'read' },
      },
    },
  });

  writeJson(path.join(workspace, '.agents', 'mcp_config.json'), {
    mcpServers: {
      'ws-server': {
        serverUrl: 'https://ws.example.com/mcp',
        headers: { 'x-ws': 'ws-value' },
      },
    },
  });

  const pluginDir = path.join(home, '.gemini', 'config', 'plugins', 'my-plugin');
  writeJson(path.join(pluginDir, 'bundled', 'mcp_config.json'), {
    servers: {
      'plugin-http': {
        serverUrl: 'https://plugin.example.com/mcp',
      },
    },
  });
  writeFile(
    path.join(pluginDir, 'skills', 'plugin-skill', 'SKILL.md'),
    ['---', 'name: Plugin Skill', 'description: Bundled with the plugin', 'tags: [plugin]', '---', '# Plugin Skill', ''].join('\n'),
  );

  writeFile(
    path.join(workspace, '.agents', 'rules', 'style.md'),
    ['---', 'name: Style Rule', 'description: House style rules', '---', 'Use two spaces.'].join('\n'),
  );
  writeFile(path.join(workspace, 'AGENTS.md'), '# Agents\nFollow repo rules.\n');
  writeFile(path.join(workspace, 'GEMINI.md'), '# Gemini\nPrefer direct edits.\n');

  /* ------------------------------ VS Code --------------------------------- */
  writeJson(path.join(appData, 'Code', 'User', 'mcp.json'), {
    servers: {
      github: {
        type: 'http',
        url: 'https://api.githubcopilot.com/mcp/',
        headers: { Authorization: 'Bearer ${input:token}' },
      },
      'vscode-stdio': {
        command: 'node',
        args: ['server.js'],
        env: { API_KEY: '${env:MOCK_API_KEY}' },
      },
    },
  });

  // Corrupted JSON: must be reported as invalid, never crash the scan.
  writeFile(path.join(appData, 'Code - Insiders', 'User', 'mcp.json'), '{ "servers": { oops: ');

  /* --------------------------- Copilot CLI -------------------------------- */
  writeJson(path.join(home, '.copilot', 'mcp-config.json'), {
    mcpServers: {
      'copilot-cli': {
        command: 'copilot-mcp',
        args: ['--stdio'],
      },
    },
  });
  writeJson(path.join(workspace, '.mcp.json'), {
    mcpServers: {
      'copilot-ws': { url: 'http://127.0.0.1:9911/mcp' },
    },
  });
  writeFile(path.join(workspace, '.github', 'copilot-instructions.md'), '# Copilot\nBe terse.\n');
  writeFile(
    path.join(workspace, '.github', 'instructions', 'api.instructions.md'),
    ['---', 'name: API Rules', 'description: REST conventions', '---', 'Use plural nouns.'].join('\n'),
  );
  writeFile(
    path.join(workspace, '.github', 'skills', 'gh-skill', 'SKILL.md'),
    ['---', 'name: GitHub Skill', 'description: Wraps gh CLI', '---', '# GitHub Skill', ''].join('\n'),
  );

  /* ------------------------------- Hermes --------------------------------- */
  writeFile(
    path.join(localAppData, 'hermes', 'config.yaml'),
    [
      'model: hermes-1',
      'mcp_servers:',
      '  hermes-files:',
      '    command: python',
      '    args:',
      '      - -m',
      '      - hermes_files',
      '    env:',
      '      HERMES_TOKEN: placeholder-value',
      '',
    ].join('\n'),
  );
  writeFile(
    path.join(localAppData, 'hermes', 'skills', 'hermes-skill', 'SKILL.md'),
    ['---', 'name: Hermes Skill', 'description: Hermes bundled skill', '---', '# Hermes Skill', ''].join('\n'),
  );

  /* --------------------------- Claude / Cursor ---------------------------- */
  writeJson(path.join(home, '.claude.json'), {
    mcpServers: {
      'claude-desktop': { command: 'claude-mcp', args: [] },
    },
  });
  writeJson(path.join(workspace, '.cursor', 'mcp.json'), {
    mcpServers: {
      'cursor-ws': { url: 'https://cursor.example.com/mcp' },
    },
  });
  writeFile(
    path.join(workspace, '.cursor', 'rules', 'no-console.mdc'),
    ['---', 'name: No Console', 'description: Ban console.log', 'tags: [lint]', '---', 'Never use console.log.'].join('\n'),
  );
  writeFile(path.join(workspace, 'CLAUDE.md'), '# Claude\nRead references first.\n');

  return {
    base,
    home,
    appData,
    localAppData,
    workspace,
    context: {
      homeDir: home,
      appDataDir: appData,
      localAppDataDir: localAppData,
      workspaceRoots: [workspace],
      customScanPaths: { scanDirs: [], mcpConfigFiles: [], skillDirs: [] },
    },
  };
}

function createTestEnv(rootDir: string) {
  return parseEnv({
    NODE_ENV: 'test',
    HUB_PUBLIC_URL: 'https://mcp.example.com',
    GATEWAY_PORT: '3333',
    ADMIN_PORT: '3334',
    OAUTH_CLIENT_ID: 'static-gemini-client',
    OAUTH_CLIENT_SECRET: 'static-gemini-secret-xyz',
    HUB_MASTER_PASSWORD: 'master-password-0123456789',
    OAUTH_EXTRA_REDIRECT_PREFIXES: '',
    DATA_DIR: path.join(rootDir, 'data'),
    CONFIG_PATH: path.join(rootDir, 'config', 'hub.config.json'),
    LOG_LEVEL: 'error',
  });
}

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) out.push(child);
    }
  };
  walk(dir);
  return out.sort((a, b) => a.localeCompare(b));
}

function snapshotTree(root: string): Array<{ path: string; content: string; mtimeMs: number }> {
  return collectFiles(root).map((file) => ({
    path: file,
    content: fs.readFileSync(file, 'utf8'),
    mtimeMs: fs.statSync(file).mtimeMs,
  }));
}

/* -------------------------------------------------------------------------- */
/* 1. Adapters parse every fixture source independently                       */
/* -------------------------------------------------------------------------- */

describe('Phase 4 — Scanner adapters', () => {
  it('parses Antigravity configs, legacy paths, workspace configs and plugin bundles (url + serverUrl)', async () => {
    const fixture = buildFixture();
    writeJson(path.join(fixture.home, '.gemini', 'antigravity', 'mcp_config.json'), {
      mcpServers: { 'legacy-antigravity': { url: 'https://legacy.example.com/mcp' } },
    });

    const result = await new AntigravityAdapter().scan(fixture.context);
    const byServer = new Map(result.mcps.map((mcp) => [mcp.serverId, mcp]));

    const stdio = byServer.get('antigravity-stdio');
    expect(stdio?.transport).toBe('stdio');
    expect(stdio?.config).toMatchObject({
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@antigravity/files'],
      env: { ANTIGRAVITY_MODE: 'read' },
    });
    expect(stdio?.hasPlaceholders).toBe(false);

    expect(byServer.get('ws-server')?.transport).toBe('http');
    expect(byServer.get('ws-server')?.config).toMatchObject({
      transport: 'http',
      url: 'https://ws.example.com/mcp',
      headers: { 'x-ws': 'ws-value' },
    });

    const plugin = byServer.get('plugin-http');
    expect(plugin?.transport).toBe('http');
    expect(plugin?.config.url).toBe('https://plugin.example.com/mcp');

    const legacy = byServer.get('legacy-antigravity');
    expect(legacy?.transport).toBe('http');
    expect(legacy?.config.url).toBe('https://legacy.example.com/mcp');

    const skillPaths = result.skills.map((skill) => skill.sourcePath);
    expect(skillPaths).toContain(path.join(fixture.home, '.gemini', 'config', 'plugins', 'my-plugin', 'skills', 'plugin-skill', 'SKILL.md'));
    expect(skillPaths).toContain(path.join(fixture.workspace, '.agents', 'rules', 'style.md'));
    expect(skillPaths).toContain(path.join(fixture.workspace, 'AGENTS.md'));
    expect(skillPaths).toContain(path.join(fixture.workspace, 'GEMINI.md'));

    const pluginSkill = result.skills.find((skill) => skill.name === 'Plugin Skill');
    expect(pluginSkill?.kind).toBe('skill');
    expect(pluginSkill?.description).toBe('Bundled with the plugin');
    expect(pluginSkill?.skillRootDir).toBe(
      path.join(fixture.home, '.gemini', 'config', 'plugins', 'my-plugin', 'skills', 'plugin-skill'),
    );
  });

  it('flags VS Code ${input:...} / ${env:...} placeholders and survives corrupted JSON', async () => {
    const fixture = buildFixture();
    const result = await new VscodeCopilotAdapter().scan(fixture.context);
    const byServer = new Map(result.mcps.map((mcp) => [mcp.serverId, mcp]));

    // VS Code `servers` container
    const github = byServer.get('github');
    expect(github?.transport).toBe('http');
    expect(github?.hasPlaceholders).toBe(true);
    expect(github?.placeholders).toEqual([
      {
        raw: '${input:token}',
        type: 'input',
        key: 'token',
        path: 'servers.github.headers.Authorization',
      },
    ]);

    const vscodeStdio = byServer.get('vscode-stdio');
    expect(vscodeStdio?.transport).toBe('stdio');
    expect(vscodeStdio?.placeholders).toEqual([
      { raw: '${env:MOCK_API_KEY}', type: 'env', key: 'MOCK_API_KEY', path: 'servers.vscode-stdio.env.API_KEY' },
    ]);

    // Copilot CLI `mcpServers` container (user + workspace)
    expect(byServer.get('copilot-cli')?.config).toMatchObject({ command: 'copilot-mcp', args: ['--stdio'] });
    expect(byServer.get('copilot-ws')?.config).toMatchObject({ transport: 'http', url: 'http://127.0.0.1:9911/mcp' });

    // Corrupted file reported, scan still returned data
    const corrupted = result.sources.find((source) => source.path.includes('Code - Insiders'));
    expect(corrupted?.status).toBe('invalid');
    expect(corrupted?.error).toMatch(/invalid JSON/i);

    const skillPaths = result.skills.map((skill) => skill.sourcePath);
    expect(skillPaths).toContain(path.join(fixture.workspace, '.github', 'copilot-instructions.md'));
    expect(skillPaths).toContain(path.join(fixture.workspace, '.github', 'instructions', 'api.instructions.md'));
    expect(skillPaths).toContain(path.join(fixture.workspace, '.github', 'skills', 'gh-skill', 'SKILL.md'));
  });

  it('parses Hermes YAML mcp_servers and bundled skills', async () => {
    const fixture = buildFixture();
    const result = await new HermesAdapter().scan(fixture.context);

    const hermes = result.mcps.find((mcp) => mcp.serverId === 'hermes-files');
    expect(hermes?.transport).toBe('stdio');
    expect(hermes?.config).toMatchObject({
      transport: 'stdio',
      command: 'python',
      args: ['-m', 'hermes_files'],
      env: { HERMES_TOKEN: 'placeholder-value' },
    });

    const skill = result.skills.find((item) => item.name === 'Hermes Skill');
    expect(skill?.sourcePath).toBe(
      path.join(fixture.localAppData, 'hermes', 'skills', 'hermes-skill', 'SKILL.md'),
    );
    expect(skill?.skillRootDir).toBe(path.join(fixture.localAppData, 'hermes', 'skills', 'hermes-skill'));
  });

  it('parses Claude/Cursor MCP configs, .mdc rules and CLAUDE.md', async () => {
    const fixture = buildFixture();
    const result = await new ClaudeCursorAdapter().scan(fixture.context);

    const serverIds = result.mcps.map((mcp) => mcp.serverId).sort();
    expect(serverIds).toEqual(['claude-desktop', 'cursor-ws']);
    expect(result.mcps.find((mcp) => mcp.serverId === 'cursor-ws')?.transport).toBe('http');

    const mdc = result.skills.find((skill) => skill.name === 'No Console');
    expect(mdc?.kind).toBe('rule');
    expect(mdc?.tags).toEqual(['lint']);
    expect(mdc?.sourcePath).toBe(path.join(fixture.workspace, '.cursor', 'rules', 'no-console.mdc'));

    expect(result.skills.some((skill) => skill.sourcePath === path.join(fixture.workspace, 'CLAUDE.md'))).toBe(true);
  });

  it('scans user-defined customScanPaths', async () => {
    const fixture = buildFixture();
    const customConfig = writeJson(path.join(fixture.base, 'custom', 'my-mcp.json'), {
      mcpServers: { 'custom-srv': { command: 'custom-cmd', args: [] } },
    });
    const customSkillDir = path.join(fixture.base, 'custom', 'skills');
    writeFile(
      path.join(customSkillDir, 'custom-skill', 'SKILL.md'),
      ['---', 'name: Custom Skill', 'description: User supplied', '---', '# Custom'].join('\n'),
    );

    const result = await new CustomAdapter().scan({
      ...fixture.context,
      customScanPaths: { scanDirs: [], mcpConfigFiles: [customConfig], skillDirs: [customSkillDir] },
    });

    expect(result.mcps.map((mcp) => mcp.serverId)).toEqual(['custom-srv']);
    expect(result.skills.map((skill) => skill.name)).toEqual(['Custom Skill']);
    expect(result.sources.find((source) => source.path === path.resolve(customConfig))?.status).toBe('parsed');
  });

  it('scans MCP configs and Skills under a user-selected directory', async () => {
    const fixture = buildFixture();
    const selectedDir = path.join(fixture.base, 'user-selected');
    writeJson(path.join(selectedDir, 'nested', 'mcp.json'), {
      servers: { 'relocated-vscode': { command: 'custom-command', args: [] } },
    });
    writeFile(
      path.join(selectedDir, 'nested', 'skills', 'custom-skill', 'SKILL.md'),
      ['---', 'name: Selected Folder Skill', '---', '# Skill'].join('\n'),
    );

    const result = await new CustomAdapter().scan({
      ...fixture.context,
      customScanPaths: { scanDirs: [selectedDir], mcpConfigFiles: [], skillDirs: [] },
    });

    expect(result.mcps.map((mcp) => mcp.serverId)).toEqual(['relocated-vscode']);
    expect(result.skills.map((skill) => skill.name)).toContain('Selected Folder Skill');
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Discovery aggregation + non-destructive import                          */
/* -------------------------------------------------------------------------- */

describe('Phase 4 — Discovery service & non-destructive import', () => {
  it('discovers all sources in parallel, then imports into hub.config.json without touching any fixture file', async () => {
    const fixture = buildFixture();
    const env = createTestEnv(fixture.base);
    const configStore = new ConfigStore({ configPath: env.configPath });
    await configStore.save(
      createDefaultConfig({
        publicBaseUrl: env.hubPublicUrl,
        workspaceRoots: [fixture.workspace],
      }),
    );

    const service = new DiscoveryService({
      getConfig: () => configStore.cachedConfig ?? configStore.loadSync(),
      configStore,
      logger: silentLogger,
      context: {
        homeDir: fixture.home,
        appDataDir: fixture.appData,
        localAppDataDir: fixture.localAppData,
      },
    });

    // Snapshot every fixture file (content + mtime) before discovery/import.
    const before = snapshotTree(fixture.base);

    const discovery = await service.discoverAssets();

    const discoveredIds = discovery.mcps.map((mcp) => mcp.serverId).sort();
    expect(discoveredIds).toEqual([
      'antigravity-stdio',
      'claude-desktop',
      'copilot-cli',
      'copilot-ws',
      'cursor-ws',
      'github',
      'hermes-files',
      'plugin-http',
      'vscode-stdio',
      'ws-server',
    ]);

    // Placeholders are surfaced at the aggregate level too.
    const github = discovery.mcps.find((mcp) => mcp.serverId === 'github');
    expect(github?.hasPlaceholders).toBe(true);
    expect(github?.placeholders[0]?.key).toBe('token');

    // Corrupt JSON is reported as an error but did not abort the scan.
    expect(discovery.errors.some((issue) => /Code - Insiders/.test(issue.path))).toBe(true);
    expect(discovery.sources.some((source) => source.status === 'invalid')).toBe(true);

    // Skills from all adapters.
    const skillNames = discovery.skills.map((skill) => skill.name).sort();
    expect(skillNames).toEqual(
      expect.arrayContaining([
        'Plugin Skill',
        'Style Rule',
            'AGENTS',
            'GEMINI',
        'API Rules',
        'GitHub Skill',
        'Hermes Skill',
        'No Console',
            'CLAUDE',
            'copilot-instructions',
      ]),
    );
    expect(discovery.skills.every((skill) => skill.alreadyImported === false)).toBe(true);

    /* ------------------------------ import -------------------------------- */
    const importResult = await service.importDiscoveredItems({
      selection: {
        mcps: [
          discovery.mcps.find((mcp) => mcp.serverId === 'github')!,
          discovery.mcps.find((mcp) => mcp.serverId === 'antigravity-stdio')!,
          discovery.mcps.find((mcp) => mcp.serverId === 'plugin-http')!,
        ],
        skills: [
          discovery.skills.find((skill) => skill.name === 'Plugin Skill')!,
          discovery.skills.find((skill) => skill.name === 'Hermes Skill')!,
        ],
      },
      placeholders: { token: 'github-token-123' },
    });

    expect(importResult.skipped).toEqual([]);
    expect(importResult.importedMcps.sort()).toEqual(['antigravity-stdio', 'github', 'plugin-http']);
    expect(importResult.importedSkills.sort()).toEqual(['hermes-skill', 'plugin-skill']);

    const persisted = configStore.cachedConfig!;
    expect(persisted.externalMcps.github).toMatchObject({
      transport: 'http',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { Authorization: 'Bearer github-token-123' },
    });
    expect(persisted.externalMcps['antigravity-stdio']).toMatchObject({
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@antigravity/files'],
    });
    expect(persisted.externalMcps['plugin-http']).toMatchObject({
      transport: 'http',
      url: 'https://plugin.example.com/mcp',
    });

    // Discovered assets are registered but NOT auto-exposed in the switch matrix.
    expect(persisted.profiles.coding?.enabledMcpServers).toEqual({});
    expect(persisted.profiles.coding?.enabledSkills).toEqual([]);

    expect(persisted.skills['plugin-skill']).toMatchObject({
      path: path.join(fixture.home, '.gemini', 'config', 'plugins', 'my-plugin', 'skills', 'plugin-skill'),
      enabled: true,
      description: 'Bundled with the plugin',
    });
    expect(persisted.skills['hermes-skill']).toMatchObject({
      path: path.join(fixture.localAppData, 'hermes', 'skills', 'hermes-skill'),
      enabled: true,
    });

    /* ------------------- read-only guarantee (fixtures) ------------------- */
    const after = snapshotTree(fixture.base);
    const fixtureBefore = before.filter((entry) => !entry.path.startsWith(path.join(fixture.base, 'config')));
    const fixtureAfter = after.filter((entry) => !entry.path.startsWith(path.join(fixture.base, 'config')));

    expect(fixtureAfter.map((entry) => entry.path)).toEqual(fixtureBefore.map((entry) => entry.path));
    for (const [index, entry] of fixtureBefore.entries()) {
      const now = fixtureAfter[index]!;
      expect(now.content).toBe(entry.content);
      expect(now.mtimeMs).toBe(entry.mtimeMs);
    }

    /* ---------------- second discovery marks alreadyImported --------------- */
    const second = await service.discoverAssets();
    const githubAgain = second.mcps.find((mcp) => mcp.serverId === 'github');
    expect(githubAgain?.alreadyImported).toBe(true);
    expect(second.mcps.find((mcp) => mcp.serverId === 'hermes-files')?.alreadyImported).toBe(false);
    expect(second.skills.find((skill) => skill.name === 'Plugin Skill')?.alreadyImported).toBe(true);
    expect(second.skills.find((skill) => skill.name === 'GitHub Skill')?.alreadyImported).toBe(false);
  });

  it('skips MCPs whose placeholders cannot be resolved, and reports them', async () => {
    const fixture = buildFixture();
    const env = createTestEnv(path.join(fixture.base, 'second'));
    const configStore = new ConfigStore({ configPath: env.configPath });
    await configStore.save(
      createDefaultConfig({ publicBaseUrl: env.hubPublicUrl, workspaceRoots: [fixture.workspace] }),
    );

    const service = new DiscoveryService({
      getConfig: () => configStore.cachedConfig ?? configStore.loadSync(),
      configStore,
      logger: silentLogger,
      context: {
        homeDir: fixture.home,
        appDataDir: fixture.appData,
        localAppDataDir: fixture.localAppData,
      },
    });

    const discovery = await service.discoverAssets();
    const vscodeStdio = discovery.mcps.find((mcp) => mcp.serverId === 'vscode-stdio')!;

    const result = await service.importDiscoveredItems({
      selection: { mcps: [vscodeStdio] },
      resolveEnv: () => undefined,
    });

    expect(result.importedMcps).toEqual([]);
    expect(result.unresolvedPlaceholders.map((item) => item.raw)).toEqual(['${env:MOCK_API_KEY}']);
    expect(result.skipped[0]?.reason).toMatch(/unresolved placeholders/i);
    expect(configStore.cachedConfig?.externalMcps).toEqual({});
  });

  it('resolves ${env:...} placeholders from the injected environment', async () => {
    const fixture = buildFixture();
    const env = createTestEnv(path.join(fixture.base, 'third'));
    const configStore = new ConfigStore({ configPath: env.configPath });
    await configStore.save(
      createDefaultConfig({ publicBaseUrl: env.hubPublicUrl, workspaceRoots: [fixture.workspace] }),
    );

    const service = new DiscoveryService({
      getConfig: () => configStore.cachedConfig ?? configStore.loadSync(),
      configStore,
      logger: silentLogger,
      context: {
        homeDir: fixture.home,
        appDataDir: fixture.appData,
        localAppDataDir: fixture.localAppData,
      },
    });

    const discovery = await service.discoverAssets();
    const vscodeStdio = discovery.mcps.find((mcp) => mcp.serverId === 'vscode-stdio')!;

    const result = await service.importDiscoveredItems({
      selection: { mcps: [vscodeStdio] },
      resolveEnv: (key) => (key === 'MOCK_API_KEY' ? 'env-secret-value' : undefined),
    });

    expect(result.importedMcps).toEqual(['vscode-stdio']);
    const persisted: HubConfig = configStore.cachedConfig!;
    expect(persisted.externalMcps['vscode-stdio']).toMatchObject({
      transport: 'stdio',
      command: 'node',
      env: { API_KEY: 'env-secret-value' },
    });
  });
});