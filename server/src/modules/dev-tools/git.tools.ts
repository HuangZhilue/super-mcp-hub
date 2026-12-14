import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { HubConfig } from '../../core/config.store.js';
import {
  errorResult,
  formatZodError,
  textResult,
  type DevToolsRuntime,
  type RegisteredTool,
} from './tool.util.js';
import { assertInWorkspace, isPathWithin } from './workspace.guard.js';

export interface GitExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface GitWorktreeInfo {
  path: string;
  head?: string;
  branch?: string;
  detached: boolean;
  bare: boolean;
  dirty?: boolean;
}

export interface WriteBranchCheckResult {
  isGitRepo: boolean;
  gitRoot?: string;
  branch?: string;
}

export function isAllowedWriteBranch(
  branch: string,
  prefixes: readonly string[],
): boolean {
  if (!branch || branch === 'HEAD') return false;
  return prefixes.some((prefix) => prefix.length > 0 && branch.startsWith(prefix));
}

function findExistingDirForPath(targetPath: string): string | undefined {
  let cursor = path.resolve(targetPath);
  while (true) {
    try {
      const stat = fs.statSync(cursor);
      if (stat.isDirectory()) return cursor;
      return path.dirname(cursor);
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return undefined;
      cursor = parent;
    }
  }
}

/**
 * Enforces `requireIsolatedBranch` for write operations inside Git repositories.
 * Non-Git directories are unaffected so standalone scripts/configs still work.
 */
export async function assertWriteBranchAllowed(
  targetPath: string,
  config: Pick<HubConfig, 'protectedBranches' | 'requireIsolatedBranch' | 'allowedWriteBranchPrefixes'>,
): Promise<WriteBranchCheckResult> {
  if (!config.requireIsolatedBranch) {
    return { isGitRepo: false };
  }

  const probeDir = findExistingDirForPath(targetPath);
  if (!probeDir) return { isGitRepo: false };

  const inside = await runGit(probeDir, ['rev-parse', '--is-inside-work-tree']);
  if (inside.exitCode !== 0 || inside.stdout.trim() !== 'true') {
    return { isGitRepo: false };
  }

  const [topRes, branchRes] = await Promise.all([
    runGit(probeDir, ['rev-parse', '--show-toplevel']),
    runGit(probeDir, ['rev-parse', '--abbrev-ref', 'HEAD']),
  ]);
  const gitRoot = topRes.exitCode === 0 ? topRes.stdout.trim() : probeDir;
  const branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : 'HEAD';

  if (config.protectedBranches.includes(branch)) {
    throw new Error(
      `Blocked: writes on protected branch "${branch}" are forbidden while requireIsolatedBranch is enabled. Use a worktree or branch matching [${config.allowedWriteBranchPrefixes.join(', ')}].`,
    );
  }

  if (!isAllowedWriteBranch(branch, config.allowedWriteBranchPrefixes)) {
    throw new Error(
      `Blocked: Hub requires isolated branch writes (requireIsolatedBranch=true). Current branch "${branch}" does not match allowedWriteBranchPrefixes [${config.allowedWriteBranchPrefixes.join(', ')}].`,
    );
  }

  return { isGitRepo: true, gitRoot, branch };
}

export async function listGitWorktrees(repoPath: string): Promise<GitWorktreeInfo[]> {
  const res = await runGit(repoPath, ['worktree', 'list', '--porcelain']);
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim() || 'git worktree list failed');
  }

  const worktrees: GitWorktreeInfo[] = [];
  let current: GitWorktreeInfo | undefined;

  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) {
        worktrees.push(current);
        current = undefined;
      }
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current) worktrees.push(current);
      current = {
        path: line.slice('worktree '.length).trim(),
        detached: false,
        bare: false,
      };
    } else if (current && line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length).trim();
    } else if (current && line.startsWith('branch ')) {
      const ref = line.slice('branch '.length).trim();
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    } else if (current && line === 'detached') {
      current.detached = true;
    } else if (current && line === 'bare') {
      current.bare = true;
    }
  }
  if (current) worktrees.push(current);

  await Promise.all(
    worktrees.map(async (wt) => {
      if (wt.bare || !fs.existsSync(wt.path)) return;
      const st = await runGit(wt.path, ['status', '--porcelain']);
      if (st.exitCode === 0) {
        wt.dirty = st.stdout.trim().length > 0;
      }
    }),
  );

  return worktrees;
}

export async function createGitWorktree(
  repoPath: string,
  branchName: string,
  worktreePath: string,
  baseRef?: string,
): Promise<GitWorktreeInfo> {
  if (!branchName.trim() || branchName.startsWith('-')) {
    throw new Error(`Invalid branchName "${branchName}"`);
  }
  if (baseRef && baseRef.startsWith('-')) {
    throw new Error(`Invalid baseRef "${baseRef}"`);
  }

  const refCheck = await runGit(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`]);
  const branchExists = refCheck.exitCode === 0;

  const args = branchExists
    ? ['worktree', 'add', worktreePath, branchName]
    : baseRef
      ? ['worktree', 'add', '-b', branchName, worktreePath, baseRef]
      : ['worktree', 'add', '-b', branchName, worktreePath];

  const addRes = await runGit(repoPath, args);
  if (addRes.exitCode !== 0) {
    throw new Error(addRes.stderr.trim() || addRes.stdout.trim() || 'git worktree add failed');
  }

  const list = await listGitWorktrees(repoPath);
  const resolvedTarget = path.resolve(worktreePath).toLowerCase();
  const matched = list.find((item) => path.resolve(item.path).toLowerCase() === resolvedTarget);
  return (
    matched ?? {
      path: path.resolve(worktreePath),
      branch: branchName,
      detached: false,
      bare: false,
      dirty: false,
    }
  );
}

export async function getGitWorktreeDiff(
  repoPath: string,
  options: { staged?: boolean; filePath?: string } = {},
): Promise<{
  branch: string;
  head: string;
  dirty: boolean;
  files: Array<{ status: string; path: string }>;
  stat: string;
  diff: string;
}> {
  const [branchRes, headRes, statusRes] = await Promise.all([
    runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(repoPath, ['rev-parse', '--short', 'HEAD']),
    runGit(repoPath, ['status', '--porcelain']),
  ]);

  const branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : 'HEAD';
  const head = headRes.exitCode === 0 ? headRes.stdout.trim() : '(none)';
  const files = statusRes.stdout
    .split(/\r?\n/)
    .filter((line) => line.length >= 4)
    .map((line) => ({
      status: line.slice(0, 2).trim() || '?',
      path: line.slice(3).trim(),
    }));

  const baseArgs = options.staged ? ['diff', '--cached'] : ['diff'];
  const pathArgs = options.filePath ? ['--', options.filePath] : [];
  const [statRes, diffRes] = await Promise.all([
    runGit(repoPath, [...baseArgs, '--stat', ...pathArgs]),
    runGit(repoPath, [...baseArgs, ...pathArgs]),
  ]);

  if (diffRes.exitCode !== 0) {
    throw new Error(diffRes.stderr.trim() || 'git diff failed');
  }

  return {
    branch,
    head,
    dirty: files.length > 0,
    files,
    stat: statRes.stdout.trim(),
    diff: diffRes.stdout,
  };
}

export async function mergeWorktreeBranch(
  repoPath: string,
  sourceBranch: string,
  options: { noFf?: boolean; message?: string } = {},
): Promise<{ currentBranch: string; mergedBranch: string; head: string; output: string }> {
  if (!sourceBranch.trim() || sourceBranch.startsWith('-')) {
    throw new Error(`Invalid sourceBranch "${sourceBranch}"`);
  }

  const branchRes = await runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const currentBranch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : 'HEAD';
  if (currentBranch === sourceBranch) {
    throw new Error(`Cannot merge branch "${sourceBranch}" into itself`);
  }

  const args = ['merge'];
  if (options.noFf) args.push('--no-ff');
  if (options.message) args.push('-m', options.message);
  args.push(sourceBranch);

  const mergeRes = await runGit(repoPath, args);
  if (mergeRes.exitCode !== 0) {
    throw new Error(mergeRes.stderr.trim() || mergeRes.stdout.trim() || 'git merge failed');
  }

  const headRes = await runGit(repoPath, ['rev-parse', '--short', 'HEAD']);
  return {
    currentBranch,
    mergedBranch: sourceBranch,
    head: headRes.exitCode === 0 ? headRes.stdout.trim() : '(unknown)',
    output: [mergeRes.stdout.trim(), mergeRes.stderr.trim()].filter(Boolean).join('\n'),
  };
}

export async function rollbackWorktree(
  repoPath: string,
  options: { targetRef?: string; cleanUntracked?: boolean } = {},
): Promise<{ branch: string; previousHead: string; currentHead: string; output: string }> {
  const targetRef = options.targetRef?.trim() || 'HEAD';
  if (targetRef.startsWith('-')) {
    throw new Error(`Invalid targetRef "${targetRef}"`);
  }

  const [branchRes, prevRes, verifyRes] = await Promise.all([
    runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(repoPath, ['rev-parse', '--short', 'HEAD']),
    runGit(repoPath, ['rev-parse', '--verify', `${targetRef}^{commit}`]),
  ]);

  if (verifyRes.exitCode !== 0) {
    throw new Error(`Unknown or invalid targetRef "${targetRef}": ${verifyRes.stderr.trim()}`);
  }

  const targetSha = verifyRes.stdout.trim();
  const resetRes = await runGit(repoPath, ['reset', '--hard', targetSha]);
  if (resetRes.exitCode !== 0) {
    throw new Error(resetRes.stderr.trim() || 'git reset --hard failed');
  }

  const outputs = [resetRes.stdout.trim()];
  if (options.cleanUntracked) {
    const cleanRes = await runGit(repoPath, ['clean', '-fd']);
    if (cleanRes.exitCode !== 0) {
      throw new Error(cleanRes.stderr.trim() || 'git clean -fd failed');
    }
    if (cleanRes.stdout.trim()) outputs.push(cleanRes.stdout.trim());
  }

  return {
    branch: branchRes.exitCode === 0 ? branchRes.stdout.trim() : 'HEAD',
    previousHead: prevRes.exitCode === 0 ? prevRes.stdout.trim() : '(none)',
    currentHead: targetSha.slice(0, 7),
    output: outputs.filter(Boolean).join('\n'),
  };
}

function runGit(
  cwd: string,
  args: readonly string[],
  extraEnv?: NodeJS.ProcessEnv,
): Promise<GitExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...args],
      {
        cwd,
        env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
        windowsHide: true,
        maxBuffer: 10 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout: stdout ?? '', stderr: stderr ?? '', exitCode: 0 });
          return;
        }
        const errObj = error as NodeJS.ErrnoException & { code?: number | string };
        if (typeof errObj.code === 'number') {
          resolve({
            stdout: stdout ?? '',
            stderr: stderr ?? '',
            exitCode: errObj.code,
          });
          return;
        }
        reject(error);
      },
    );
  });
}

function guardPath(runtime: DevToolsRuntime, targetPath: string): string {
  const config = runtime.getConfig();
  return assertInWorkspace(targetPath, config.workspaceRoots, {
    extraBlockedDirs: runtime.extraBlockedDirs,
    homeDir: runtime.homeDir,
    repoRoot: runtime.repoRoot,
    configPath: runtime.env.configPath,
    dataDir: runtime.env.dataDir,
  });
}

async function resolveGuardedRepo(
  runtime: DevToolsRuntime,
  repoPath: string,
): Promise<{ realRepoPath: string; gitRoot: string }> {
  const realRepoPath = guardPath(runtime, repoPath);
  const stat = fs.statSync(realRepoPath);
  if (!stat.isDirectory()) {
    throw new Error(`repoPath is not a directory: ${repoPath}`);
  }

  const check = await runGit(realRepoPath, ['rev-parse', '--is-inside-work-tree']);
  if (check.exitCode !== 0 || check.stdout.trim() !== 'true') {
    throw new Error(`Not a Git repository: ${realRepoPath}`);
  }

  const topRes = await runGit(realRepoPath, ['rev-parse', '--show-toplevel']);
  if (topRes.exitCode !== 0 || !topRes.stdout.trim()) {
    throw new Error(`Unable to determine Git top-level directory for ${realRepoPath}`);
  }
  const gitRoot = guardPath(runtime, topRes.stdout.trim());
  return { realRepoPath, gitRoot };
}

function resolveRepoSubpath(
  runtime: DevToolsRuntime,
  gitRoot: string,
  targetPath: string,
): string {
  const candidate = path.isAbsolute(targetPath)
    ? targetPath
    : path.resolve(gitRoot, targetPath);
  const realTarget = guardPath(runtime, candidate);
  if (!isPathWithin(realTarget, gitRoot)) {
    throw new Error(`Path "${targetPath}" is outside repository "${gitRoot}"`);
  }
  return path.relative(gitRoot, realTarget).replace(/\\/g, '/') || '.';
}

function sanitizeCheckpointLabel(label: string): string {
  const cleaned = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'snapshot';
}

function formatCheckpointTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  );
}

/* -------------------------------------------------------------------------- */
/* Schemas                                                                    */
/* -------------------------------------------------------------------------- */

const gitStatusSchema = z.object({
  repoPath: z.string().min(1),
});

const gitDiffSchema = z.object({
  repoPath: z.string().min(1),
  filePath: z.string().min(1).optional(),
  staged: z.boolean().default(false),
  createReviewLink: z.boolean().default(true),
});

const gitLogSchema = z.object({
  repoPath: z.string().min(1),
  limit: z.number().int().min(1).max(100).default(10),
});

const gitCheckpointSchema = z.object({
  repoPath: z.string().min(1),
  label: z.string().min(1).max(80),
});

const gitCommitSchema = z.object({
  repoPath: z.string().min(1),
  message: z.string().trim().min(1),
  paths: z.array(z.string().min(1)).optional(),
});

const gitRollbackSchema = z.object({
  repoPath: z.string().min(1),
  targetRef: z.string().trim().min(1),
});

/* -------------------------------------------------------------------------- */
/* Factory                                                                    */
/* -------------------------------------------------------------------------- */

export function createGitTools(runtime: DevToolsRuntime): RegisteredTool[] {
  const gitStatusTool: RegisteredTool = {
    name: 'git_status',
    description: 'Inspect current branch, ahead/behind counts, and working tree / staged changes.',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
      },
      required: ['repoPath'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Git Status',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async (args) => {
      const parsed = gitStatusSchema.safeParse(args);
      if (!parsed.success) return errorResult(formatZodError(parsed.error));

      try {
        const { gitRoot } = await resolveGuardedRepo(runtime, parsed.data.repoPath);
        const res = await runGit(gitRoot, ['status', '--porcelain=v2', '--branch']);
        if (res.exitCode !== 0) {
          return errorResult(res.stderr.trim() || 'git status failed');
        }

        let branch = '(unknown)';
        let upstream = '(none)';
        let ahead = 0;
        let behind = 0;
        const changes: string[] = [];

        for (const line of res.stdout.split(/\r?\n/)) {
          if (!line) continue;
          if (line.startsWith('# branch.head ')) {
            branch = line.slice('# branch.head '.length).trim();
          } else if (line.startsWith('# branch.upstream ')) {
            upstream = line.slice('# branch.upstream '.length).trim();
          } else if (line.startsWith('# branch.ab ')) {
            const match = /\+(\d+)\s+-(\d+)/.exec(line);
            if (match) {
              ahead = Number(match[1]);
              behind = Number(match[2]);
            }
          } else if (!line.startsWith('#')) {
            changes.push(line);
          }
        }

        const header = [
          `Repository: ${gitRoot}`,
          `Branch: ${branch} (upstream: ${upstream}, ahead: ${ahead}, behind: ${behind})`,
          `Dirty entries: ${changes.length}`,
        ];
        if (changes.length > 0) {
          header.push('', ...changes);
        }
        return textResult(header.join('\n'));
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  };

  const gitDiffTool: RegisteredTool = {
    name: 'git_diff',
    description:
      'Generate a Unified Diff for unstaged or staged changes in a repository (optionally scoped to one filePath) and optionally create a review link.',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        filePath: { type: 'string' },
        staged: { type: 'boolean', default: false },
        createReviewLink: { type: 'boolean', default: true },
      },
      required: ['repoPath'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Git Diff',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async (args) => {
      const parsed = gitDiffSchema.safeParse(args);
      if (!parsed.success) return errorResult(formatZodError(parsed.error));

      const { repoPath, filePath, staged, createReviewLink } = parsed.data;
      try {
        const { gitRoot } = await resolveGuardedRepo(runtime, repoPath);
        const gitArgs = ['diff'];
        if (staged) gitArgs.push('--staged');
        if (filePath) {
          const relPath = resolveRepoSubpath(runtime, gitRoot, filePath);
          gitArgs.push('--', relPath);
        }

        const res = await runGit(gitRoot, gitArgs);
        if (res.exitCode !== 0) {
          return errorResult(res.stderr.trim() || 'git diff failed');
        }

        const diffText = res.stdout.trimEnd();
        if (!diffText) {
          return textResult(`No ${staged ? 'staged ' : ''}diff found in ${gitRoot}.`);
        }

        let reviewNote = '';
        if (createReviewLink && runtime.createReviewLink) {
          const reviewUrl = await runtime.createReviewLink({
            source: 'git_diff',
            repoPath: gitRoot,
            ...(filePath ? { filePath: resolveRepoSubpath(runtime, gitRoot, filePath) } : {}),
            diffText,
            meta: { staged },
          });
          if (reviewUrl) {
            reviewNote = `\n\nReview link: ${reviewUrl}`;
          }
        }

        return textResult(`${diffText}${reviewNote}`);
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  };

  const gitLogTool: RegisteredTool = {
    name: 'git_log',
    description: 'Show recent git commit history for a repository.',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
      },
      required: ['repoPath'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Git Log',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async (args) => {
      const parsed = gitLogSchema.safeParse(args);
      if (!parsed.success) return errorResult(formatZodError(parsed.error));

      try {
        const { gitRoot } = await resolveGuardedRepo(runtime, parsed.data.repoPath);
        const res = await runGit(gitRoot, [
          'log',
          '-n',
          String(parsed.data.limit),
          '--date=iso',
          '--pretty=format:%h | %ad | %an | %s',
        ]);
        if (res.exitCode !== 0) {
          if (/does not have any commits yet/i.test(res.stderr)) {
            return textResult(`Repository ${gitRoot} has no commits yet.`);
          }
          return errorResult(res.stderr.trim() || 'git log failed');
        }
        return textResult(res.stdout.trim() || `Repository ${gitRoot} has no commits yet.`);
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  };

  const gitCheckpointTool: RegisteredTool = {
    name: 'git_checkpoint',
    description:
      'Create a recoverable Git checkpoint tag before editing (capturing uncommitted changes in a detached snapshot commit without switching branches or modifying the index).',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        label: { type: 'string', minLength: 1, maxLength: 80 },
      },
      required: ['repoPath', 'label'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Create Git Checkpoint',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    handler: async (args) => {
      const parsed = gitCheckpointSchema.safeParse(args);
      if (!parsed.success) return errorResult(formatZodError(parsed.error));

      const { repoPath, label } = parsed.data;
      try {
        const { gitRoot } = await resolveGuardedRepo(runtime, repoPath);

        const headRes = await runGit(gitRoot, ['rev-parse', '--verify', 'HEAD']);
        if (headRes.exitCode !== 0) {
          return errorResult(
            `Cannot create checkpoint: repository has no HEAD commit (${headRes.stderr.trim()})`,
          );
        }
        const headSha = headRes.stdout.trim();

        const branchRes = await runGit(gitRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
        const branchName = branchRes.exitCode === 0 ? branchRes.stdout.trim() : 'HEAD';

        const statusRes = await runGit(gitRoot, ['status', '--porcelain']);
        if (statusRes.exitCode !== 0) {
          return errorResult(statusRes.stderr.trim() || 'git status failed');
        }
        const isDirty = statusRes.stdout.trim().length > 0;

        const rand = crypto.randomBytes(2).toString('hex');
        const checkpointRef = `checkpoint/${formatCheckpointTimestamp()}-${rand}-${sanitizeCheckpointLabel(label)}`;
        let snapshotSha = headSha;

        if (isDirty) {
          const indexPathRes = await runGit(gitRoot, ['rev-parse', '--git-path', 'index']);
          if (indexPathRes.exitCode !== 0) {
            return errorResult(indexPathRes.stderr.trim() || 'Failed to locate git index');
          }
          const realIndexPath = path.resolve(gitRoot, indexPathRes.stdout.trim());
          const tmpIndexPath = path.join(
            os.tmpdir(),
            `hub-git-idx-${crypto.randomBytes(6).toString('hex')}`,
          );

          try {
            if (fs.existsSync(realIndexPath)) {
              fs.copyFileSync(realIndexPath, tmpIndexPath);
            }

            const tempEnv = { GIT_INDEX_FILE: tmpIndexPath };
            const addRes = await runGit(gitRoot, ['add', '-A'], tempEnv);
            if (addRes.exitCode !== 0) {
              return errorResult(addRes.stderr.trim() || 'git add -A failed for checkpoint');
            }

            const treeRes = await runGit(gitRoot, ['write-tree'], tempEnv);
            if (treeRes.exitCode !== 0) {
              return errorResult(treeRes.stderr.trim() || 'git write-tree failed for checkpoint');
            }
            const treeSha = treeRes.stdout.trim();

            const commitTreeRes = await runGit(
              gitRoot,
              ['commit-tree', treeSha, '-p', headSha, '-m', `checkpoint: ${label}`],
              tempEnv,
            );
            if (commitTreeRes.exitCode !== 0) {
              return errorResult(
                commitTreeRes.stderr.trim() || 'git commit-tree failed for checkpoint',
              );
            }
            snapshotSha = commitTreeRes.stdout.trim();
          } finally {
            try {
              fs.rmSync(tmpIndexPath, { force: true });
            } catch {
              /* ignore */
            }
          }
        }

        const tagRes = await runGit(gitRoot, ['tag', checkpointRef, snapshotSha]);
        if (tagRes.exitCode !== 0) {
          return errorResult(tagRes.stderr.trim() || `git tag ${checkpointRef} failed`);
        }

        return textResult(
          [
            `Checkpoint created successfully.`,
            `checkpointRef: ${checkpointRef}`,
            `snapshotSha: ${snapshotSha}`,
            `branch: ${branchName}`,
            `capturedDirtyWorktree: ${String(isDirty)}`,
          ].join('\n'),
        );
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  };

  const gitCommitTool: RegisteredTool = {
    name: 'git_commit',
    description:
      'Stage and commit changes in a repository. Hard-blocks direct commits on protectedBranches (e.g. main/master).',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        message: { type: 'string', minLength: 1 },
        paths: { type: 'array', items: { type: 'string' } },
      },
      required: ['repoPath', 'message'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Git Commit',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    handler: async (args) => {
      const parsed = gitCommitSchema.safeParse(args);
      if (!parsed.success) return errorResult(formatZodError(parsed.error));

      const { repoPath, message, paths } = parsed.data;
      try {
        const { gitRoot } = await resolveGuardedRepo(runtime, repoPath);

        const branchRes = await runGit(gitRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
        if (branchRes.exitCode !== 0) {
          return errorResult(branchRes.stderr.trim() || 'Failed to resolve current branch');
        }
        const currentBranch = branchRes.stdout.trim();
        const config = runtime.getConfig();
        const protectedBranches = config.protectedBranches;

        if (protectedBranches.includes(currentBranch)) {
          return errorResult(
            `Blocked: direct commits to protected branch "${currentBranch}" are forbidden (protectedBranches: [${protectedBranches.join(', ')}]). Switch to a feature branch first.`,
          );
        }

        await assertWriteBranchAllowed(gitRoot, config);

        let relPaths: string[] | undefined;
        if (paths && paths.length > 0) {
          relPaths = paths.map((p) => resolveRepoSubpath(runtime, gitRoot, p));
          const addRes = await runGit(gitRoot, ['add', '--', ...relPaths]);
          if (addRes.exitCode !== 0) {
            return errorResult(addRes.stderr.trim() || 'git add failed');
          }
        } else {
          const stagedRes = await runGit(gitRoot, ['diff', '--cached', '--name-only']);
          if (stagedRes.exitCode !== 0) {
            return errorResult(stagedRes.stderr.trim() || 'git diff --cached failed');
          }
          if (!stagedRes.stdout.trim()) {
            const addAllRes = await runGit(gitRoot, ['add', '-A']);
            if (addAllRes.exitCode !== 0) {
              return errorResult(addAllRes.stderr.trim() || 'git add -A failed');
            }
          }
        }

        const commitArgs = relPaths
          ? ['commit', '-m', message, '--', ...relPaths]
          : ['commit', '-m', message];
        const commitRes = await runGit(gitRoot, commitArgs);
        if (commitRes.exitCode !== 0) {
          return errorResult(
            commitRes.stderr.trim() || commitRes.stdout.trim() || 'git commit failed',
          );
        }

        const shaRes = await runGit(gitRoot, ['rev-parse', '--short', 'HEAD']);
        const sha = shaRes.exitCode === 0 ? shaRes.stdout.trim() : '(unknown)';
        return textResult(
          `Committed on branch ${currentBranch} (${sha}):\n${commitRes.stdout.trim()}`,
        );
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  };

  const gitRollbackTool: RegisteredTool = {
    name: 'git_rollback',
    description:
      'Reset the repository working tree and current branch HEAD to a specified checkpointRef or commit ref (`git reset --hard`).',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        targetRef: { type: 'string', minLength: 1 },
      },
      required: ['repoPath', 'targetRef'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Git Rollback',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    handler: async (args) => {
      const parsed = gitRollbackSchema.safeParse(args);
      if (!parsed.success) return errorResult(formatZodError(parsed.error));

      const { repoPath, targetRef } = parsed.data;
      if (targetRef.startsWith('-')) {
        return errorResult(`Invalid targetRef "${targetRef}": ref cannot start with "-"`);
      }

      try {
        const { gitRoot } = await resolveGuardedRepo(runtime, repoPath);
        await assertWriteBranchAllowed(gitRoot, runtime.getConfig());

        const prevRes = await runGit(gitRoot, ['rev-parse', '--short', 'HEAD']);
        const previousHead = prevRes.exitCode === 0 ? prevRes.stdout.trim() : '(none)';

        const verifyRes = await runGit(gitRoot, [
          'rev-parse',
          '--verify',
          `${targetRef}^{commit}`,
        ]);
        if (verifyRes.exitCode !== 0) {
          return errorResult(
            `Unknown or invalid targetRef "${targetRef}": ${verifyRes.stderr.trim()}`,
          );
        }
        const targetSha = verifyRes.stdout.trim();

        const resetRes = await runGit(gitRoot, ['reset', '--hard', targetSha]);
        if (resetRes.exitCode !== 0) {
          return errorResult(resetRes.stderr.trim() || 'git reset --hard failed');
        }

        return textResult(
          [
            `Rolled back repository ${gitRoot} to ${targetRef} (${targetSha.slice(0, 7)}).`,
            `previousHead: ${previousHead}`,
            `currentHead: ${targetSha.slice(0, 7)}`,
            resetRes.stdout.trim(),
          ]
            .filter(Boolean)
            .join('\n'),
        );
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  };

  return [
    gitStatusTool,
    gitDiffTool,
    gitLogTool,
    gitCheckpointTool,
    gitCommitTool,
    gitRollbackTool,
  ];
}
