import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';

import { ConfigStore, createDefaultConfig, type HubConfig } from '../core/config.store.js';
import { HubDatabase } from '../core/db.js';
import { parseEnv } from '../core/env.js';
import { createLogger } from '../core/logger.js';
import { isProcessAlive } from '../core/process.util.js';
import { createAdminApp, createGatewayApp } from '../index.js';
import { createFileTools } from '../modules/dev-tools/file.tools.js';
import { createGitTools } from '../modules/dev-tools/git.tools.js';
import { createShellTools, ShellJobManager } from '../modules/dev-tools/shell.tools.js';
import type { DevToolsRuntime, RegisteredTool } from '../modules/dev-tools/tool.util.js';
import {
  assertInWorkspace,
  isPathWithin,
  normalizeForCompare,
  WorkspaceGuardError,
} from '../modules/dev-tools/workspace.guard.js';
import { ToolRegistryService } from '../modules/gateway/tool-registry.service.js';
import { OAuthStore } from '../modules/oauth/oauth.store.js';

const tempDirs: string[] = [];
const disposables: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hub-p2-${prefix}-`));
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

// Valid 1x1 transparent PNG
const ONE_BY_ONE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function toolMap(tools: RegisteredTool[]): Map<string, RegisteredTool> {
  return new Map(tools.map((t) => [t.name, t]));
}

function parseKvOutput(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (line === '--- output ---') break;
    const idx = line.indexOf(': ');
    if (idx > 0) {
      out[line.slice(0, idx).trim()] = line.slice(idx + 2).trim();
    }
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* 1. Workspace Sandbox & Credential Blacklist                                */
/* -------------------------------------------------------------------------- */

describe('Phase 2 — Workspace Guard & Credential Blacklist', () => {
  it('blocks ../ traversal, symlink escapes, dangling symlinks, and normalizes Windows drive casing', () => {
    const base = makeTempDir('guard');
    const workspace = path.join(base, 'workspace');
    const outside = path.join(base, 'outside');
    const outsideDir = path.join(base, 'outside-dir');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const insideFile = path.join(workspace, 'hello.txt');
    const outsideFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(insideFile, 'ok', 'utf8');
    fs.writeFileSync(outsideFile, 'nope', 'utf8');
    fs.writeFileSync(outside, 'nope', 'utf8');

    // Valid inside file and non-existent nested file
    expect(assertInWorkspace(insideFile, [workspace])).toBe(fs.realpathSync(insideFile));
    expect(
      assertInWorkspace(path.join(workspace, 'nested', 'new-file.ts'), [workspace]),
    ).toContain('new-file.ts');

    // ../ traversal (existing and non-existing)
    expect(() =>
      assertInWorkspace(path.join(workspace, '..', 'outside'), [workspace]),
    ).toThrowError(WorkspaceGuardError);
    expect(() =>
      assertInWorkspace(path.join(workspace, '..', 'does-not-exist.txt'), [workspace]),
    ).toThrowError(WorkspaceGuardError);

    // Windows drive-letter casing normalization
    if (process.platform === 'win32') {
      const upperDrive = workspace.replace(/^([a-z]):/, (_, d: string) => `${d.toUpperCase()}:`);
      const lowerFile = insideFile.replace(/^([A-Za-z]):/, (_, d: string) => `${d.toLowerCase()}:`);
      expect(normalizeForCompare(upperDrive, 'win32')).toBe(
        normalizeForCompare(workspace, 'win32'),
      );
      expect(isPathWithin(lowerFile, upperDrive, 'win32')).toBe(true);
      expect(normalizeForCompare(assertInWorkspace(lowerFile, [upperDrive]), 'win32')).toBe(
        normalizeForCompare(fs.realpathSync(insideFile), 'win32'),
      );
    }

    // File symlink & directory junction/symlink escape
    const fileLink = path.join(workspace, 'escape-file.txt');
    const dirLink = path.join(workspace, 'escape-dir');
    const danglingLink = path.join(workspace, 'escape-dangling');
    fs.symlinkSync(outsideFile, fileLink, 'file');
    fs.symlinkSync(outsideDir, dirLink, process.platform === 'win32' ? 'junction' : 'dir');
    fs.symlinkSync(path.join(outsideDir, 'future.txt'), danglingLink, 'file');

    expect(() => assertInWorkspace(fileLink, [workspace])).toThrowError(WorkspaceGuardError);
    expect(() => assertInWorkspace(path.join(dirLink, 'secret.txt'), [workspace])).toThrowError(
      WorkspaceGuardError,
    );
    expect(() => assertInWorkspace(danglingLink, [workspace])).toThrowError(WorkspaceGuardError);
  });

  it('refuses ~/.ssh, ~/.aws, ~/.gemini and Hub .env/config/data even if parent dirs are whitelisted', () => {
    const fakeEnvRoot = makeTempDir('hub-env');
    const fakeHome = path.join(fakeEnvRoot, 'home');
    const fakeRepo = path.join(fakeEnvRoot, 'hub-repo');
    const sshDir = path.join(fakeHome, '.ssh');
    const awsDir = path.join(fakeHome, '.aws');
    const geminiDir = path.join(fakeHome, '.gemini');
    const hubConfigDir = path.join(fakeRepo, 'config');
    const hubDataDir = path.join(fakeRepo, 'data');

    fs.mkdirSync(sshDir, { recursive: true });
    fs.mkdirSync(awsDir, { recursive: true });
    fs.mkdirSync(geminiDir, { recursive: true });
    fs.mkdirSync(hubConfigDir, { recursive: true });
    fs.mkdirSync(hubDataDir, { recursive: true });

    fs.writeFileSync(path.join(sshDir, 'id_rsa'), 'PRIVATE KEY', 'utf8');
    fs.writeFileSync(path.join(awsDir, 'credentials'), 'AWS_SECRET', 'utf8');
    fs.writeFileSync(path.join(geminiDir, 'settings.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(fakeRepo, '.env'), 'HUB_MASTER_PASSWORD=secret', 'utf8');
    fs.writeFileSync(path.join(hubConfigDir, 'hub.config.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(hubDataDir, 'hub.sqlite'), '', 'utf8');

    // Even when fakeHome and fakeRepo are explicitly added to workspaceRoots, blacklist still wins!
    const roots = [fakeHome, fakeRepo];
    const guardOpts = {
      homeDir: fakeHome,
      repoRoot: fakeRepo,
      configPath: path.join(hubConfigDir, 'hub.config.json'),
      dataDir: hubDataDir,
    };

    const blockedTargets = [
      path.join(sshDir, 'id_rsa'),
      path.join(awsDir, 'credentials'),
      path.join(geminiDir, 'settings.json'),
      path.join(fakeHome, '.gnupg', 'secring.gpg'),
      path.join(fakeHome, '.kube', 'config'),
      path.join(fakeHome, '.docker', 'config.json'),
      path.join(fakeHome, '.config', 'gh', 'hosts.yml'),
      path.join(fakeRepo, '.env'),
      path.join(hubConfigDir, 'hub.config.json'),
      path.join(hubDataDir, 'hub.sqlite'),
    ];

    for (const target of blockedTargets) {
      let caught: unknown;
      try {
        assertInWorkspace(target, roots, guardOpts);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(WorkspaceGuardError);
      expect((caught as WorkspaceGuardError).code).toBe('BLOCKED_SENSITIVE_PATH');
    }

    // Legitimate non-sensitive file under fakeHome still succeeds
    const normalFile = path.join(fakeHome, 'projects', 'app.ts');
    fs.mkdirSync(path.dirname(normalFile), { recursive: true });
    fs.writeFileSync(normalFile, 'export const x = 1;', 'utf8');
    expect(assertInWorkspace(normalFile, roots, guardOpts)).toBe(fs.realpathSync(normalFile));
  });
});

/* -------------------------------------------------------------------------- */
/* 2. File & Atomic Multi-Patch Tools                                         */
/* -------------------------------------------------------------------------- */

describe('Phase 2 — File & Atomic Patch Tools', () => {
  it('supports fs_list, fs_read (text + PNG image), fs_batch_read, fs_search (rg + node fallback), fs_write_new, and atomic multi-patch fs_edit', async () => {
    const base = makeTempDir('files');
    const ws = path.join(base, 'repo');
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'node_modules', 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.git', 'objects'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'dist'), { recursive: true });

    fs.writeFileSync(path.join(ws, 'node_modules', 'pkg', 'index.js'), 'SEARCH_TOKEN', 'utf8');
    fs.writeFileSync(path.join(ws, '.git', 'HEAD'), 'ref: refs/heads/main', 'utf8');
    fs.writeFileSync(path.join(ws, 'dist', 'out.js'), 'SEARCH_TOKEN', 'utf8');

    const fileA = path.join(ws, 'src', 'a.ts');
    const fileB = path.join(ws, 'src', 'b.ts');
    const fileC = path.join(ws, 'src', 'c.ts');
    fs.writeFileSync(fileA, 'export const alpha = 1;\nexport const target = "SEARCH_TOKEN";\n', 'utf8');
    fs.writeFileSync(fileB, 'export const beta = 2;\nexport const marker = "SEARCH_TOKEN";\n', 'utf8');
    fs.writeFileSync(fileC, 'line1\nline2\nline3\nline4\n', 'utf8');

    const pngPath = path.join(ws, 'logo.png');
    const pngBytes = Buffer.from(ONE_BY_ONE_PNG_BASE64, 'base64');
    fs.writeFileSync(pngPath, pngBytes);

    const env = createTestEnv(base);
    const config = createDefaultConfig({ workspaceRoots: [ws] });
    const runtime: DevToolsRuntime = {
      getConfig: () => config,
      env,
      logger: silentLogger,
    };

    const tools = toolMap(createFileTools(runtime));
    const fallbackTools = toolMap(
      createFileTools(runtime, { rgBinary: 'nonexistent-rg-binary-phase2-test' }),
    );

    // fs_list ignores node_modules, .git, dist
    const listRes = await tools.get('fs_list')!.handler({ dirPath: ws, maxDepth: 2 }, {});
    expect(listRes.isError).toBeUndefined();
    const listText = (listRes.content[0] as { type: 'text'; text: string }).text;
    expect(listText).toContain('src/');
    expect(listText).toContain('a.ts');
    expect(listText).not.toContain('node_modules');
    expect(listText).not.toContain('.git');
    expect(listText).not.toContain('dist');

    // fs_read PNG -> image block
    const imgRes = await tools.get('fs_read')!.handler({ filePath: pngPath }, {});
    expect(imgRes.isError).toBeUndefined();
    expect(imgRes.content).toEqual([
      {
        type: 'image',
        data: ONE_BY_ONE_PNG_BASE64,
        mimeType: 'image/png',
      },
    ]);

    // fs_read text -> numbered lines
    const textReadRes = await tools
      .get('fs_read')!
      .handler({ filePath: fileC, startLine: 2, endLine: 3 }, {});
    expect(textReadRes.isError).toBeUndefined();
    const textReadOut = (textReadRes.content[0] as { type: 'text'; text: string }).text;
    expect(textReadOut).toContain('2| line2');
    expect(textReadOut).toContain('3| line3');
    expect(textReadOut).not.toContain('1| line1');

    // fs_batch_read -> reads 3 files concurrently & isolates 1 missing file
    const batchRes = await tools.get('fs_batch_read')!.handler(
      {
        items: [
          { filePath: fileA },
          { filePath: fileB },
          { filePath: fileC, startLine: 1, endLine: 2 },
          { filePath: path.join(ws, 'missing.ts') },
        ],
      },
      {},
    );
    expect(batchRes.isError).toBeUndefined();
    const batchText = (batchRes.content[0] as { type: 'text'; text: string }).text;
    expect(batchText).toContain('export const alpha = 1;');
    expect(batchText).toContain('export const beta = 2;');
    expect(batchText).toContain('1| line1');
    expect(batchText).toContain('[ERROR]');

    // fs_search (primary + forced pure-Node fallback)
    const searchRes = await tools
      .get('fs_search')!
      .handler({ query: 'SEARCH_TOKEN', dirPath: ws, glob: '*.ts' }, {});
    const searchText = (searchRes.content[0] as { type: 'text'; text: string }).text;
    expect(searchText).toContain('src/a.ts:2:');
    expect(searchText).toContain('src/b.ts:2:');

    const fallbackSearchRes = await fallbackTools
      .get('fs_search')!
      .handler({ query: 'SEARCH_TOKEN', dirPath: ws, glob: '*.ts' }, {});
    const fallbackText = (fallbackSearchRes.content[0] as { type: 'text'; text: string }).text;
    expect(fallbackText).toContain('node fallback');
    expect(fallbackText).toContain('src/a.ts:2:');
    expect(fallbackText).toContain('src/b.ts:2:');

    // fs_write_new creates new file and refuses overwrite=false
    const newFilePath = path.join(ws, 'src', 'created.ts');
    const writeRes = await tools
      .get('fs_write_new')!
      .handler({ filePath: newFilePath, content: 'export const v = 1;\n' }, {});
    expect(writeRes.isError).toBeUndefined();
    expect(fs.readFileSync(newFilePath, 'utf8')).toBe('export const v = 1;\n');

    const dupWriteRes = await tools
      .get('fs_write_new')!
      .handler({ filePath: newFilePath, content: 'overwritten' }, {});
    expect(dupWriteRes.isError).toBe(true);
    expect(fs.readFileSync(newFilePath, 'utf8')).toBe('export const v = 1;\n');

    // fs_edit atomic failure: patch 1 matches, patch 2 does not -> file MUST stay byte-identical
    const patchTarget = path.join(ws, 'src', 'multi.ts');
    const originalMulti = [
      'export const header = "v1";',
      'export function compute(x: number) {',
      '  return x + 1;',
      '}',
      'export const footer = "end";',
      '',
    ].join('\n');
    fs.writeFileSync(patchTarget, originalMulti, 'utf8');
    const beforeBytes = fs.readFileSync(patchTarget);

    const failedEdit = await tools.get('fs_edit')!.handler(
      {
        filePath: patchTarget,
        edits: [
          { oldText: 'export const header = "v1";', newText: 'export const header = "v2";' },
          { oldText: 'return x + 999;', newText: 'return x + 2;' },
        ],
      },
      {},
    );
    expect(failedEdit.isError).toBe(true);
    const failedEditMsg = (failedEdit.content[0] as { type: 'text'; text: string }).text;
    expect(failedEditMsg).toContain('patch #2');
    expect(Buffer.compare(fs.readFileSync(patchTarget), beforeBytes)).toBe(0);

    // fs_edit atomic multi-patch success (including literal '$' characters)
    const okEdit = await tools.get('fs_edit')!.handler(
      {
        filePath: patchTarget,
        edits: [
          { oldText: 'export const header = "v1";', newText: 'export const header = "$100";' },
          { oldText: 'return x + 1;', newText: 'return x + 2;' },
          { oldText: 'export const footer = "end";', newText: 'export const footer = "done";' },
        ],
      },
      {},
    );
    expect(okEdit.isError).toBeUndefined();
    const diffOut = (okEdit.content[0] as { type: 'text'; text: string }).text;
    expect(diffOut).toContain('@@');
    expect(diffOut).toContain('-export const header = "v1";');
    expect(diffOut).toContain('+export const header = "$100";');
    expect(diffOut).toContain('+  return x + 2;');
    expect(fs.readFileSync(patchTarget, 'utf8')).toContain('export const header = "$100";');
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Controlled Git Tools                                                    */
/* -------------------------------------------------------------------------- */

describe('Phase 2 — Controlled Git Tools', () => {
  it('runs checkpoint -> edit -> diff -> blocks commit on main -> feature branch commit -> rollback', async () => {
    const base = makeTempDir('git');
    const repo = path.join(base, 'repo');
    fs.mkdirSync(repo, { recursive: true });

    execFileSync('git', ['init'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['checkout', '-B', 'main'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'tester@example.com'], {
      cwd: repo,
      windowsHide: true,
    });
    execFileSync('git', ['config', 'user.name', 'Hub Tester'], { cwd: repo, windowsHide: true });

    const appFile = path.join(repo, 'app.ts');
    fs.writeFileSync(appFile, 'export const version = 1;\n', 'utf8');
    execFileSync('git', ['add', 'app.ts'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'chore: initial commit'], {
      cwd: repo,
      windowsHide: true,
    });

    const env = createTestEnv(base);
    const config = createDefaultConfig({
      workspaceRoots: [repo],
      protectedBranches: ['main', 'master'],
    });
    const runtime: DevToolsRuntime = {
      getConfig: () => config,
      env,
      logger: silentLogger,
    };
    const gitTools = toolMap(createGitTools(runtime));

    // 1. Create checkpoint before editing
    const cpRes = await gitTools
      .get('git_checkpoint')!
      .handler({ repoPath: repo, label: 'before refactor' }, {});
    expect(cpRes.isError).toBeUndefined();
    const cpText = (cpRes.content[0] as { type: 'text'; text: string }).text;
    const cpMatch = /checkpointRef:\s*(\S+)/.exec(cpText);
    expect(cpMatch).not.toBeNull();
    const checkpointRef = cpMatch![1]!;

    // 2. Modify tracked file and check git_diff + git_status
    fs.writeFileSync(appFile, 'export const version = 2;\n', 'utf8');

    const statusRes = await gitTools.get('git_status')!.handler({ repoPath: repo }, {});
    expect((statusRes.content[0] as { type: 'text'; text: string }).text).toContain('Branch: main');

    const diffRes = await gitTools
      .get('git_diff')!
      .handler({ repoPath: repo, filePath: 'app.ts', createReviewLink: false }, {});
    const diffText = (diffRes.content[0] as { type: 'text'; text: string }).text;
    expect(diffText).toContain('-export const version = 1;');
    expect(diffText).toContain('+export const version = 2;');

    // 3. Direct commit on protected branch 'main' MUST be blocked
    const blockedCommit = await gitTools
      .get('git_commit')!
      .handler({ repoPath: repo, message: 'feat: bad direct commit' }, {});
    expect(blockedCommit.isError).toBe(true);
    expect((blockedCommit.content[0] as { type: 'text'; text: string }).text).toContain('main');

    // 4. Switch to feature branch and commit
    execFileSync('git', ['checkout', '-b', 'feat/phase2-test'], { cwd: repo, windowsHide: true });
    const okCommit = await gitTools
      .get('git_commit')!
      .handler({ repoPath: repo, message: 'feat: bump version to 2' }, {});
    expect(okCommit.isError).toBeUndefined();
    expect((okCommit.content[0] as { type: 'text'; text: string }).text).toContain(
      'feat/phase2-test',
    );

    const logRes = await gitTools.get('git_log')!.handler({ repoPath: repo, limit: 5 }, {});
    expect((logRes.content[0] as { type: 'text'; text: string }).text).toContain(
      'feat: bump version to 2',
    );

    // 5. Rollback to checkpointRef restores v1
    const rbRes = await gitTools
      .get('git_rollback')!
      .handler({ repoPath: repo, targetRef: checkpointRef }, {});
    expect(rbRes.isError).toBeUndefined();
    expect(fs.readFileSync(appFile, 'utf8')).toBe('export const version = 1;\n');

    // 6. Verify dirty-worktree checkpoint captures uncommitted edits without altering current branch
    fs.writeFileSync(appFile, 'export const version = 99;\n', 'utf8');
    const dirtyCp = await gitTools
      .get('git_checkpoint')!
      .handler({ repoPath: repo, label: 'dirty-save' }, {});
    const dirtyCpText = (dirtyCp.content[0] as { type: 'text'; text: string }).text;
    expect(dirtyCpText).toContain('capturedDirtyWorktree: true');
    const dirtyRef = /checkpointRef:\s*(\S+)/.exec(dirtyCpText)![1]!;

    fs.writeFileSync(appFile, 'export const version = 999;\n', 'utf8');
    await gitTools.get('git_rollback')!.handler({ repoPath: repo, targetRef: dirtyRef }, {});
    expect(fs.readFileSync(appFile, 'utf8')).toBe('export const version = 99;\n');
  });
});

/* -------------------------------------------------------------------------- */
/* 4. Hybrid Sync/Async Shell Tools                                           */
/* -------------------------------------------------------------------------- */

describe('Phase 2 — Hybrid Shell Tools', () => {
  it('completes short commands synchronously, backgrounds long commands, strips ANSI, kills process tree, and blocks dangerous commands', async () => {
    const base = makeTempDir('shell');
    const ws = path.join(base, 'ws');
    fs.mkdirSync(ws, { recursive: true });

    const env = createTestEnv(base);
    const config = createDefaultConfig({ workspaceRoots: [ws] });
    const runtime: DevToolsRuntime = {
      getConfig: () => config,
      env,
      logger: silentLogger,
    };
    const jobManager = new ShellJobManager({ logger: silentLogger });
    disposables.push(() => jobManager.dispose());

    const { tools } = createShellTools(runtime, jobManager);
    const shellMap = toolMap(tools);

    // 1. Blocked command intercepted before spawn
    const blockedRes = await shellMap
      .get('exec_start')!
      .handler({ command: 'git push origin main --force', cwd: ws }, {});
    expect(blockedRes.isError).toBe(true);
    expect((blockedRes.content[0] as { type: 'text'; text: string }).text).toContain('Blocked');

    // 2. Short command completes synchronously
    const shortRes = await shellMap.get('exec_start')!.handler(
      {
        command: 'node -e "console.log(\'sync-ok\')"',
        cwd: ws,
        waitSec: 5,
      },
      {},
    );
    expect(shortRes.isError).toBeUndefined();
    const shortText = (shortRes.content[0] as { type: 'text'; text: string }).text;
    const shortKv = parseKvOutput(shortText);
    expect(shortKv.status).toBe('completed');
    expect(shortKv.exitCode).toBe('0');
    expect(shortText).toContain('sync-ok');

    // 3. Long command transitions to background, ANSI is stripped on poll, and exec_kill terminates process tree
    const longCmd =
      'node -e "console.log(\'\\x1b[32mBG_STARTED\\x1b[0m\'); setTimeout(() => {}, 60000)"';
    const bgRes = await shellMap.get('exec_start')!.handler(
      {
        command: longCmd,
        cwd: ws,
        waitSec: 0.25,
      },
      {},
    );
    expect(bgRes.isError).toBeUndefined();
    const bgText = (bgRes.content[0] as { type: 'text'; text: string }).text;
    const bgKv = parseKvOutput(bgText);
    expect(bgKv.status).toBe('running');
    expect(bgKv.jobId).toMatch(/^job_/);
    const pid = Number(bgKv.pid);
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    expect(isProcessAlive(pid)).toBe(true);

    // Poll briefly and confirm ANSI escape sequence is stripped
    const pollRes = await shellMap
      .get('exec_poll')!
      .handler({ jobId: bgKv.jobId!, waitSec: 0.4 }, {});
    expect(pollRes.isError).toBeUndefined();
    const pollText = (pollRes.content[0] as { type: 'text'; text: string }).text;
    expect(pollText).toContain('BG_STARTED');
    expect(pollText).not.toContain('\x1b[');

    // Kill process tree and verify pid is gone
    const killRes = await shellMap.get('exec_kill')!.handler({ jobId: bgKv.jobId! }, {});
    expect(killRes.isError).toBeUndefined();
    const killText = (killRes.content[0] as { type: 'text'; text: string }).text;
    expect(killText).toContain('status: killed');
    expect(isProcessAlive(pid)).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* 5. Streamable HTTP /mcp Protocol & Dynamic Instructions                    */
/* -------------------------------------------------------------------------- */

describe('Phase 2 — Streamable HTTP /mcp Gateway', () => {
  it('enforces OAuth, handles HEAD/GET/DELETE/notifications/initialize/tools, and switches instructions by codingMode', async () => {
    const base = makeTempDir('gateway');
    const ws = path.join(base, 'project');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# Project Rules\n', 'utf8');
    const pngPath = path.join(ws, 'sample.png');
    fs.writeFileSync(pngPath, Buffer.from(ONE_BY_ONE_PNG_BASE64, 'base64'));

    const env = createTestEnv(base);
    const db = new HubDatabase({ dbPath: env.dbPath });
    disposables.push(() => db.close());

    const configStore = new ConfigStore({ configPath: env.configPath });
    const initialConfig: HubConfig = createDefaultConfig({
      publicBaseUrl: env.hubPublicUrl,
      codingMode: 'direct',
      workspaceRoots: [ws],
    });
    await configStore.save(initialConfig);

    const oauthStore = new OAuthStore({ db, env });
    const tokenPair = oauthStore.issueInitialTokens('static-gemini-client');
    const bearer = `Bearer ${tokenPair.accessToken}`;

    const toolRegistry = new ToolRegistryService({
      getConfig: () => configStore.cachedConfig ?? configStore.loadSync(),
      env,
      logger: silentLogger,
    });
    disposables.push(() => toolRegistry.dispose());

    const gateway = createGatewayApp({
      env,
      configStore,
      db,
      oauthStore,
      toolRegistry,
      logger: silentLogger,
    });
    const admin = createAdminApp({
      env,
      configStore,
      db,
      oauthStore,
      toolRegistry,
      logger: silentLogger,
    });

    // Unauthenticated HEAD /mcp -> 401 + WWW-Authenticate
    const unauthHead = await request(gateway).head('/mcp');
    expect(unauthHead.status).toBe(401);
    expect(unauthHead.headers['www-authenticate']).toContain(
      'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"',
    );

    // Authenticated HEAD /mcp -> 200; GET -> 405; DELETE -> 204
    const authHead = await request(gateway).head('/mcp').set('Authorization', bearer);
    expect(authHead.status).toBe(200);

    const authGet = await request(gateway).get('/mcp').set('Authorization', bearer);
    expect(authGet.status).toBe(405);
    expect(authGet.headers.allow).toContain('POST');

    const authDelete = await request(gateway).delete('/mcp').set('Authorization', bearer);
    expect(authDelete.status).toBe(204);

    // Isolation: /api/admin/* stays 404 on Gateway; /mcp is 404 on Admin
    const gwAdminProbe = await request(gateway).get('/api/admin/overview');
    expect(gwAdminProbe.status).toBe(404);
    const adminMcpProbe = await request(admin).post('/mcp').send({});
    expect(adminMcpProbe.status).toBe(404);

    // Notification (no id) -> 202 Accepted
    const notifRes = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notifRes.status).toBe(202);

    // initialize (direct mode, protocol 2025-11-25)
    const initDirect = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'gemini', version: '1.0' },
        },
      });
    expect(initDirect.status).toBe(200);
    expect(initDirect.body.result.protocolVersion).toBe('2025-11-25');
    expect(initDirect.body.result.capabilities.tools.listChanged).toBe(true);
    const directInstructions: string = initDirect.body.result.instructions;
    expect(Buffer.byteLength(directInstructions, 'utf8')).toBeLessThanOrEqual(8 * 1024);
    expect(directInstructions).toContain('codingMode: direct');
    expect(directInstructions).toContain('git_checkpoint');
    expect(directInstructions).toContain('fs_edit');
    expect(directInstructions).toContain(ws);
    expect(directInstructions).toContain('AGENTS.md');

    // Switch active profile codingMode to handoff and verify initialize negotiates 2025-03-26 & updates instructions
    const handoffConfig = structuredClone(configStore.cachedConfig!);
    handoffConfig.codingMode = 'handoff';
    handoffConfig.profiles.coding!.codingMode = 'handoff';
    await configStore.save(handoffConfig);

    const initHandoff = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      });
    expect(initHandoff.status).toBe(200);
    expect(initHandoff.body.result.protocolVersion).toBe('2025-03-26');
    const handoffInstructions: string = initHandoff.body.result.instructions;
    expect(handoffInstructions).toContain('codingMode: handoff');
    expect(handoffInstructions).toContain('GEMINI_TASK.md');

    // tools/list returns all 18 default built-in tools (15 dev + 3 skill) with all 4 boolean annotations
    const listRes = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    expect(listRes.status).toBe(200);
    const listedTools = listRes.body.result.tools as Array<{
      name: string;
      annotations: Record<string, unknown>;
    }>;
    expect(listedTools.length).toBe(20);
    const listedNames = new Set(listedTools.map((t) => t.name));
    for (const expectedName of [
      'workspace_list',
      'fs_list',
      'fs_read',
      'fs_read_image',
      'fs_batch_read',
      'fs_search',
      'fs_edit',
      'fs_write_new',
      'git_status',
      'git_diff',
      'git_log',
      'git_checkpoint',
      'git_commit',
      'git_rollback',
      'exec_start',
      'exec_poll',
      'exec_kill',
      'skill_list',
      'skill_read',
      'skill_read_asset',
    ]) {
      expect(listedNames.has(expectedName)).toBe(true);
    }
    for (const tool of listedTools) {
      expect(typeof tool.annotations.readOnlyHint).toBe('boolean');
      expect(typeof tool.annotations.destructiveHint).toBe('boolean');
      expect(typeof tool.annotations.idempotentHint).toBe('boolean');
      expect(typeof tool.annotations.openWorldHint).toBe('boolean');
    }

    // tools/call fs_read on PNG returns inline MCP image block
    const callImg = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'fs_read', arguments: { filePath: pngPath } },
      });
    expect(callImg.status).toBe(200);
    expect(callImg.body.result.content).toEqual([
      { type: 'image', data: ONE_BY_ONE_PNG_BASE64, mimeType: 'image/png' },
    ]);

    // Disabling a tool in the active profile blocks tools/call immediately
    const restrictedConfig = structuredClone(configStore.cachedConfig!);
    restrictedConfig.profiles.coding!.enabledBuiltinTools = ['fs_list'];
    await configStore.save(restrictedConfig);

    const callBlockedTool = await request(gateway)
      .post('/mcp')
      .set('Authorization', bearer)
      .send({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'fs_read', arguments: { filePath: pngPath } },
      });
    expect(callBlockedTool.status).toBe(200);
    expect(callBlockedTool.body.error).toBeDefined();
    expect(callBlockedTool.body.error.code).toBe(-32602);
  });
});
