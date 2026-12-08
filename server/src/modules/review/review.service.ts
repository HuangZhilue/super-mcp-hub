/**
 * Phase 5 — Diff review snapshots.
 *
 * `fs_edit` (when `createReviewLink=true`) and `git_diff` hand their Unified Diff
 * to this service. A 32-byte random token addresses a short-lived (default 30 min)
 * SQLite row in `diff_reviews`, so a human can review, commit, or roll back the
 * change from the loopback console (and, when explicitly enabled, from the public
 * Gateway port with a master-password re-confirmation).
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { HubConfig } from '../../core/config.store.js';
import type { DiffReviewRow, HubDatabase } from '../../core/db.js';
import type { HubEnv } from '../../core/env.js';
import { redactText, rootLogger, type Logger } from '../../core/logger.js';
import type { ReviewLinkRequest } from '../dev-tools/tool.util.js';
import { assertInWorkspace } from '../dev-tools/workspace.guard.js';

export const REVIEW_TTL_MS = 30 * 60 * 1000;
/** Spec: 32 random bytes → 43-char base64url token. */
export const REVIEW_TOKEN_BYTES = 32;
/** Snapshots larger than this cannot be auto-rolled back (use Git instead). */
export const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;

export type ReviewSource = 'fs_edit' | 'git_diff';

export type ReviewErrorCode = 'not_found' | 'expired' | 'conflict' | 'blocked' | 'guard' | 'git';

export class ReviewError extends Error {
  readonly code: ReviewErrorCode;
  readonly status: number;

  constructor(code: ReviewErrorCode, status: number, message: string) {
    super(message);
    this.name = 'ReviewError';
    this.code = code;
    this.status = status;
  }
}

export interface ReviewLinks {
  /** Local console URL (`http://127.0.0.1:3334/#/review/<token>`). */
  admin: string;
  /** Public Gateway URL, only present when `publicDiffReview === true`. */
  public?: string;
}

export interface ReviewMeta {
  repoPath?: string;
  /** Content before the patch (fs_edit only) — enables rollback. */
  beforeText?: string;
  /** Content after the patch (fs_edit only) — enables a content check. */
  afterText?: string;
  snapshotOmitted?: boolean;
  snapshotBytes?: number;
  staged?: boolean;
  [key: string]: unknown;
}

export interface ReviewDetail {
  token: string;
  source: ReviewSource;
  createdAt: number;
  expiresAt: number;
  expired: boolean;
  repoPath: string | null;
  filePath: string | null;
  baseRef: string | null;
  headRef: string | null;
  diffText: string;
  /** Snapshot metadata with raw file contents removed (only flags are exposed). */
  meta: Record<string, unknown>;
  committedAt: number | null;
  rolledBackAt: number | null;
  canCommit: boolean;
  canRollback: boolean;
  links: ReviewLinks;
}

export interface CreateReviewResult {
  token: string;
  createdAt: number;
  expiresAt: number;
  links: ReviewLinks;
  /** Public link when exposed, otherwise the local console link. */
  reviewUrl: string;
}

export interface CommitInfo {
  sha: string;
  branch: string;
  message: string;
}

export interface CommitResult {
  detail: ReviewDetail;
  commit: CommitInfo;
}

export interface RollbackResult {
  detail: ReviewDetail;
  restored: string;
}

export interface ReviewServiceOptions {
  db: HubDatabase;
  env: HubEnv;
  getConfig: () => HubConfig;
  logger?: Logger;
  now?: () => number;
  ttlMs?: number;
  homeDir?: string;
  repoRoot?: string;
}

interface GitRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function execGit(cwd: string, args: readonly string[]): Promise<GitRunResult> {
  return new Promise((resolve) => {
    execFile('git', [...args], { cwd, windowsHide: true, maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) {
        resolve({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
        return;
      }
      const rawCode = (error as NodeJS.ErrnoException).code;
      resolve({
        code: typeof rawCode === 'number' ? rawCode : 1,
        stdout: stdout ?? '',
        stderr: stderr ?? error.message ?? '',
      });
    });
  });
}

/** Extracts the repo-relative paths touched by a Unified Diff. */
export function extractDiffPaths(diffText: string): string[] {
  const paths = new Set<string>();
  const lines = diffText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // `diff --git a/foo b/foo` is the most reliable source (handles renames).
    const gitMatch = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (gitMatch) {
      if (gitMatch[1] && gitMatch[1] !== '/dev/null') paths.add(gitMatch[1]);
      if (gitMatch[2] && gitMatch[2] !== '/dev/null') paths.add(gitMatch[2]);
      continue;
    }
    const plusMatch = /^\+\+\+ (?:b\/)?(.+)$/.exec(line);
    if (plusMatch && plusMatch[1] && plusMatch[1] !== '/dev/null') {
      paths.add(plusMatch[1].trim());
    }
  }
  return [...paths].filter((item) => item !== '');
}

function parseMeta(raw: string): ReviewMeta {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as ReviewMeta;
    }
  } catch {
    /* ignore malformed meta */
  }
  return {};
}

/** Public-safe projection: never ship raw file contents back over HTTP. */
function sanitizeMeta(meta: ReviewMeta): Record<string, unknown> {
  const { beforeText, afterText, ...rest } = meta;
  return {
    ...rest,
    hasSnapshot: typeof beforeText === 'string' || typeof afterText === 'string',
    ...(typeof beforeText === 'string' ? { beforeBytes: Buffer.byteLength(beforeText, 'utf8') } : {}),
    ...(typeof afterText === 'string' ? { afterBytes: Buffer.byteLength(afterText, 'utf8') } : {}),
  };
}

function writeFileAtomicSync(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  let handle: number | undefined;
  try {
    handle = fs.openSync(tmpPath, 'w');
    fs.writeFileSync(handle, content, 'utf8');
    fs.fsyncSync(handle);
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      /* ignore */
    }
    throw error;
  }
}

export class ReviewService {
  private readonly db: HubDatabase;
  private readonly env: HubEnv;
  private readonly getConfig: () => HubConfig;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly homeDir?: string;
  private readonly repoRoot?: string;

  constructor(options: ReviewServiceOptions) {
    this.db = options.db;
    this.env = options.env;
    this.getConfig = options.getConfig;
    this.logger = options.logger ?? rootLogger.child('review');
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? REVIEW_TTL_MS;
    this.homeDir = options.homeDir;
    this.repoRoot = options.repoRoot;
  }

  /* ------------------------------------------------------------------------ */
  /* Links                                                                    */
  /* ------------------------------------------------------------------------ */

  private links(token: string): ReviewLinks {
    const admin = `http://127.0.0.1:${this.env.adminPort}/#/review/${token}`;
    if (this.getConfig().publicDiffReview === true) {
      return { admin, public: `${this.env.hubPublicUrl}/review/${token}` };
    }
    return { admin };
  }

  /* ------------------------------------------------------------------------ */
  /* Create / read                                                            */
  /* ------------------------------------------------------------------------ */

  async createReview(input: ReviewLinkRequest): Promise<CreateReviewResult> {
    const now = this.now();
    this.purgeExpired(now);

    const token = crypto.randomBytes(REVIEW_TOKEN_BYTES).toString('base64url');
    const meta: ReviewMeta = { ...(input.meta ?? {}) };

    // Snapshot guard: never let a huge file blow up SQLite or the JSON response.
    const before = typeof meta.beforeText === 'string' ? meta.beforeText : undefined;
    const after = typeof meta.afterText === 'string' ? meta.afterText : undefined;
    if (before !== undefined || after !== undefined) {
      const bytes =
        Buffer.byteLength(before ?? '', 'utf8') + Buffer.byteLength(after ?? '', 'utf8');
      if (bytes > MAX_SNAPSHOT_BYTES) {
        delete meta.beforeText;
        delete meta.afterText;
        meta.snapshotOmitted = true;
        meta.snapshotBytes = bytes;
      }
    }

    let repoPath = input.repoPath ?? (typeof meta.repoPath === 'string' ? meta.repoPath : undefined);
    if (repoPath === undefined && input.filePath) {
      const top = await execGit(path.dirname(input.filePath), ['rev-parse', '--show-toplevel']);
      if (top.code === 0 && top.stdout.trim() !== '') repoPath = top.stdout.trim();
    }
    if (repoPath !== undefined) meta.repoPath = repoPath;

    let headRef = input.headRef;
    if (headRef === undefined && repoPath !== undefined) {
      const head = await execGit(repoPath, ['rev-parse', 'HEAD']);
      if (head.code === 0) headRef = head.stdout.trim();
    }

    const expiresAt = now + this.ttlMs;
    this.db.run(
      `INSERT INTO diff_reviews (
        token, created_at, expires_at, source, repo_path, file_path, base_ref, head_ref,
        diff_text, meta, committed_at, rolled_back_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
      [
        token,
        now,
        expiresAt,
        input.source,
        repoPath ?? null,
        input.filePath ?? null,
        input.baseRef ?? null,
        headRef ?? null,
        input.diffText,
        JSON.stringify(meta),
      ],
    );

    const links = this.links(token);
    this.logger.info('created diff review snapshot', {
      token: token.slice(0, 8),
      source: input.source,
      filePath: input.filePath ?? null,
      repoPath: repoPath ?? null,
      publicDiffReview: links.public !== undefined,
    });

    return { token, createdAt: now, expiresAt, links, reviewUrl: links.public ?? links.admin };
  }

  /** Convenience adapter consumed by `DevToolsRuntime.createReviewLink`. */
  async createReviewLink(input: ReviewLinkRequest): Promise<string> {
    const result = await this.createReview(input);
    return result.reviewUrl;
  }

  getReview(token: string): ReviewDetail {
    const row = this.requireRow(token);
    return this.toDetail(row, row.expires_at <= this.now());
  }

  /** Number of unexpired review snapshots (admin overview). */
  countActive(): number {
    const row = this.db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM diff_reviews WHERE expires_at > ?',
      [this.now()],
    );
    return Number(row?.n ?? 0);
  }

  purgeExpired(now: number = this.now()): number {
    return this.db.run('DELETE FROM diff_reviews WHERE expires_at <= ?', [now]);
  }

  /* ------------------------------------------------------------------------ */
  /* Commit                                                                   */
  /* ------------------------------------------------------------------------ */

  async commitReview(token: string, options: { message?: string } = {}): Promise<CommitResult> {
    const row = this.requireLiveRow(token);
    if (row.committed_at !== null) {
      throw new ReviewError('conflict', 409, 'This review snapshot has already been committed');
    }
    if (row.rolled_back_at !== null) {
      throw new ReviewError('conflict', 409, 'This review snapshot was rolled back and cannot be committed');
    }

    const meta = parseMeta(row.meta);
    const message = (options.message?.trim() || `chore(review): apply ${token.slice(0, 8)}`).slice(
      0,
      500,
    );
    const config = this.getConfig();

    let repoPath: string;
    let paths: string[] = [];

    if (row.source === 'git_diff') {
      repoPath = this.guardPath(
        row.repo_path ?? (typeof meta.repoPath === 'string' ? meta.repoPath : ''),
      );
          // Stage only the paths this snapshot actually describes, so unrelated
          // worktree edits made after the review was created are never swept in.
          const touched = extractDiffPaths(row.diff_text);
          const stagePaths = touched.length > 0 ? touched : ['.'];
          const stage = await execGit(repoPath, ['add', '--', ...stagePaths]);
      if (stage.code !== 0) {
        throw new ReviewError('git', 500, `git add failed: ${redactText(stage.stderr.trim())}`);
      }
          paths = stagePaths;
    } else {
      if (!row.file_path) {
        throw new ReviewError('conflict', 409, 'Review snapshot has no target file to commit');
      }
      const filePath = this.guardPath(row.file_path);
      const repo =
        row.repo_path ??
        (typeof meta.repoPath === 'string'
          ? meta.repoPath
          : await this.toplevelFor(path.dirname(filePath)));
      if (!repo) {
        throw new ReviewError(
          'conflict',
          409,
          'The edited file is not inside a Git repository; commit it manually',
        );
      }
      repoPath = this.guardPath(repo);
      const rel = path.relative(repoPath, filePath).replace(/\\/g, '/');
      const stage = await execGit(repoPath, ['add', '--', rel]);
      if (stage.code !== 0) {
        throw new ReviewError('git', 500, `git add failed: ${redactText(stage.stderr.trim())}`);
      }
      paths = [rel];
    }

    const branchRes = await execGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const branch = branchRes.code === 0 ? branchRes.stdout.trim() : 'HEAD';
    if (config.protectedBranches.includes(branch)) {
      throw new ReviewError(
        'blocked',
        403,
        `Blocked: direct commits to protected branch "${branch}" are forbidden; switch to a feature branch first`,
      );
    }

    const commitArgs =
      paths.length > 0 ? ['commit', '-m', message, '--', ...paths] : ['commit', '-m', message];
    const commitRes = await execGit(repoPath, commitArgs);
    if (commitRes.code !== 0) {
      throw new ReviewError(
        'git',
        409,
        `git commit failed: ${redactText(commitRes.stderr.trim() || commitRes.stdout.trim() || 'unknown error')}`,
      );
    }

    const shaRes = await execGit(repoPath, ['rev-parse', '--short', 'HEAD']);
    const sha = shaRes.code === 0 ? shaRes.stdout.trim() : '(unknown)';

    this.db.run('UPDATE diff_reviews SET committed_at = ? WHERE token = ?', [this.now(), token]);
    const updated = this.requireRow(token);

    this.logger.info('review committed', {
      token: token.slice(0, 8),
      source: row.source,
      repoPath,
      sha,
      branch,
    });

    return { detail: this.toDetail(updated, false), commit: { sha, branch, message } };
  }

  /* ------------------------------------------------------------------------ */
  /* Rollback                                                                 */
  /* ------------------------------------------------------------------------ */

  async rollbackReview(token: string): Promise<RollbackResult> {
    const row = this.requireLiveRow(token);
    if (row.committed_at !== null) {
      throw new ReviewError(
        'conflict',
        409,
        'This review snapshot was already committed; use git_rollback with a checkpoint instead',
      );
    }
    if (row.rolled_back_at !== null) {
      throw new ReviewError('conflict', 409, 'This review snapshot has already been rolled back');
    }

    const meta = parseMeta(row.meta);
    let restored: string;

    if (row.source === 'git_diff') {
      const repoPath = this.guardPath(
        row.repo_path ?? (typeof meta.repoPath === 'string' ? meta.repoPath : ''),
      );
      const headRef = row.head_ref ?? row.base_ref;
      if (!headRef) {
        throw new ReviewError(
          'conflict',
          409,
          'No base commit recorded for this diff; roll back with git_rollback instead',
        );
      }
      const reset = await execGit(repoPath, ['reset', '--hard', headRef]);
      if (reset.code !== 0) {
        throw new ReviewError('git', 500, `git reset --hard failed: ${redactText(reset.stderr.trim())}`);
      }
      restored = `git reset --hard ${headRef.slice(0, 12)} in ${repoPath}`;
    } else {
      if (!row.file_path) {
        throw new ReviewError('conflict', 409, 'Review snapshot has no target file to restore');
      }
      if (typeof meta.beforeText !== 'string') {
        throw new ReviewError(
          'conflict',
          409,
          meta.snapshotOmitted === true
            ? 'Snapshot content was too large to store; roll back with git_rollback instead'
            : 'No pre-change snapshot is stored for this review; use git_rollback instead',
        );
      }
      const filePath = this.guardPath(row.file_path);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(filePath);
      } catch {
        throw new ReviewError('conflict', 409, `Target file no longer exists: ${filePath}`);
      }
      if (!stat.isFile()) {
        throw new ReviewError('conflict', 409, `Target is not a regular file: ${filePath}`);
      }
      writeFileAtomicSync(filePath, meta.beforeText);
      restored = `restored ${filePath} to its pre-change content`;
    }

    this.db.run('UPDATE diff_reviews SET rolled_back_at = ? WHERE token = ?', [this.now(), token]);
    const updated = this.requireRow(token);

    this.logger.info('review rolled back', {
      token: token.slice(0, 8),
      source: row.source,
      restored,
    });

    return { detail: this.toDetail(updated, false), restored };
  }

  /* ------------------------------------------------------------------------ */
  /* Internals                                                                */
  /* ------------------------------------------------------------------------ */

  private requireRow(token: string): DiffReviewRow {
    if (typeof token !== 'string' || token.trim() === '') {
      throw new ReviewError('not_found', 404, 'Review token is required');
    }
    const row = this.db.get<DiffReviewRow>('SELECT * FROM diff_reviews WHERE token = ?', [token]);
    if (!row) {
      throw new ReviewError('not_found', 404, 'Review link not found or already expired');
    }
    return row;
  }

  private requireLiveRow(token: string): DiffReviewRow {
    const row = this.requireRow(token);
    if (row.expires_at <= this.now()) {
      throw new ReviewError('expired', 410, 'Review link has expired (default TTL: 30 minutes)');
    }
    return row;
  }

  private guardPath(target: string): string {
    if (typeof target !== 'string' || target.trim() === '') {
      throw new ReviewError('conflict', 409, 'Review snapshot has no target path');
    }
    const config = this.getConfig();
    try {
      return assertInWorkspace(target, config.workspaceRoots, {
        ...(this.homeDir ? { homeDir: this.homeDir } : {}),
        ...(this.repoRoot ? { repoRoot: this.repoRoot } : {}),
        configPath: this.env.configPath,
        dataDir: this.env.dataDir,
      });
    } catch (error) {
      throw new ReviewError(
        'guard',
        403,
        `Access denied: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async toplevelFor(dir: string): Promise<string | undefined> {
    const res = await execGit(dir, ['rev-parse', '--show-toplevel']);
    return res.code === 0 && res.stdout.trim() !== '' ? res.stdout.trim() : undefined;
  }

  private toDetail(row: DiffReviewRow, expired: boolean): ReviewDetail {
    const meta = parseMeta(row.meta);
    const live = !expired && row.committed_at === null && row.rolled_back_at === null;
    const hasSnapshot = typeof meta.beforeText === 'string';
    return {
      token: row.token,
      source: row.source === 'git_diff' ? 'git_diff' : 'fs_edit',
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      expired,
      repoPath: row.repo_path,
      filePath: row.file_path,
      baseRef: row.base_ref,
      headRef: row.head_ref,
      diffText: row.diff_text,
      meta: sanitizeMeta(meta),
      committedAt: row.committed_at,
      rolledBackAt: row.rolled_back_at,
      canCommit: live,
      canRollback: live && (row.source === 'git_diff' || hasSnapshot),
      links: this.links(row.token),
    };
  }
}