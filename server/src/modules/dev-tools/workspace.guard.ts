import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT } from '../../core/env.js';

export type WorkspaceGuardErrorCode =
  | 'INVALID_PATH'
  | 'EMPTY_WORKSPACE_ROOTS'
  | 'BLOCKED_SENSITIVE_PATH'
  | 'OUTSIDE_WORKSPACE';

export class WorkspaceGuardError extends Error {
  readonly code: WorkspaceGuardErrorCode;
  readonly targetPath: string;

  constructor(code: WorkspaceGuardErrorCode, targetPath: string, message: string) {
    super(message);
    this.name = 'WorkspaceGuardError';
    this.code = code;
    this.targetPath = targetPath;
  }
}

export interface WorkspaceGuardOptions {
  extraBlockedDirs?: readonly string[];
  homeDir?: string;
  repoRoot?: string;
  configPath?: string;
  dataDir?: string;
  platform?: NodeJS.Platform;
}

export function normalizeForCompare(
  inputPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  let cleaned = inputPath.trim();
  if (platform === 'win32') {
    if (cleaned.startsWith('\\\\?\\UNC\\')) {
      cleaned = `\\\\${cleaned.slice('\\\\?\\UNC\\'.length)}`;
    } else if (cleaned.startsWith('\\\\?\\')) {
      cleaned = cleaned.slice('\\\\?\\'.length);
    }
  }

  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  let resolved = pathImpl.resolve(cleaned);
  const root = pathImpl.parse(resolved).root;
  while (resolved.length > root.length && (resolved.endsWith('\\') || resolved.endsWith('/'))) {
    resolved = resolved.slice(0, -1);
  }

  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isPathWithin(
  childPath: string,
  parentDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const child = normalizeForCompare(childPath, platform);
  const parent = normalizeForCompare(parentDir, platform);
  const sep = platform === 'win32' ? '\\' : '/';
  if (child === parent) return true;
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;
  return child.startsWith(prefix);
}

/**
 * Resolves `targetPath` to its canonical realpath. If the target does not exist
 * yet, walks upward to the nearest existing ancestor (resolving any dangling
 * symlinks encountered along the way) and re-attaches the non-existent suffix.
 */
export function resolveRealPath(
  targetPath: string,
  maxSymlinkHops = 40,
): { realPath: string; exists: boolean } {
  if (targetPath.includes('\0')) {
    throw new WorkspaceGuardError('INVALID_PATH', targetPath, 'Path contains NUL byte');
  }

  const abs = path.resolve(targetPath);

  try {
    const real = fs.realpathSync(abs);
    return { realPath: real, exists: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw new WorkspaceGuardError(
        'INVALID_PATH',
        targetPath,
        `Cannot resolve path "${targetPath}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // Target does not exist directly; walk upward to find the nearest existing ancestor or dangling symlink.
  const pending: string[] = [];
  let cursor = abs;

  while (true) {
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(cursor);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        const parent = path.dirname(cursor);
        if (parent === cursor) {
          return { realPath: abs, exists: false };
        }
        pending.unshift(path.basename(cursor));
        cursor = parent;
        continue;
      }
      throw new WorkspaceGuardError(
        'INVALID_PATH',
        targetPath,
        `Cannot inspect path "${cursor}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (stat.isSymbolicLink()) {
      if (maxSymlinkHops <= 0) {
        throw new WorkspaceGuardError('INVALID_PATH', targetPath, 'Too many symlink hops');
      }
      const linkTarget = fs.readlinkSync(cursor);
      const resolvedTarget = path.resolve(path.dirname(cursor), linkTarget);
      const rejoined = pending.length > 0 ? path.resolve(resolvedTarget, ...pending) : resolvedTarget;
      const nested = resolveRealPath(rejoined, maxSymlinkHops - 1);
      return { realPath: nested.realPath, exists: false };
    }

    const realAncestor = fs.realpathSync(cursor);
    const joined = pending.length > 0 ? path.resolve(realAncestor, ...pending) : realAncestor;
    return { realPath: joined, exists: false };
  }
}

function addResolvedCandidate(set: Set<string>, rawPath: string): void {
  const abs = path.resolve(rawPath);
  set.add(abs);
  try {
    const { realPath } = resolveRealPath(abs);
    set.add(realPath);
  } catch {
    /* ignore unresolvable optional candidate */
  }
}

export function getHardcodedBlockedPaths(options?: {
  homeDir?: string;
  repoRoot?: string;
  configPath?: string;
  dataDir?: string;
}): string[] {
  const home = options?.homeDir ?? os.homedir();
  const repo = options?.repoRoot ?? REPO_ROOT;

  const candidates = new Set<string>();
  const homeBlocked = [
    path.join(home, '.ssh'),
    path.join(home, '.aws'),
    path.join(home, '.gnupg'),
    path.join(home, '.kube'),
    path.join(home, '.docker'),
    path.join(home, '.config', 'gh'),
    path.join(home, '.gemini'),
  ];

  for (const item of homeBlocked) {
    addResolvedCandidate(candidates, item);
  }

  const hubBlocked = [
    path.join(repo, '.env'),
    path.join(repo, 'config'),
    path.join(repo, 'data'),
  ];

  for (const item of hubBlocked) {
    addResolvedCandidate(candidates, item);
  }

  if (options?.configPath) {
    addResolvedCandidate(candidates, options.configPath);
  }
  if (options?.dataDir) {
    addResolvedCandidate(candidates, options.dataDir);
  }

  return [...candidates];
}

export function assertInWorkspace(
  targetPath: string,
  roots: readonly string[],
  extraBlockedDirsOrOptions?: readonly string[] | WorkspaceGuardOptions,
): string {
  if (typeof targetPath !== 'string' || targetPath.trim() === '' || targetPath.includes('\0')) {
    throw new WorkspaceGuardError(
      'INVALID_PATH',
      String(targetPath ?? ''),
      'Target path must be a non-empty valid path',
    );
  }

  if (!roots || roots.length === 0) {
    throw new WorkspaceGuardError(
      'EMPTY_WORKSPACE_ROOTS',
      targetPath,
      'No workspaceRoots are configured; access is denied',
    );
  }

  const options: WorkspaceGuardOptions = Array.isArray(extraBlockedDirsOrOptions)
    ? { extraBlockedDirs: extraBlockedDirsOrOptions }
    : ((extraBlockedDirsOrOptions as WorkspaceGuardOptions | undefined) ?? {});

  const platform = options.platform ?? process.platform;
  const absTarget = path.resolve(targetPath);
  const { realPath: realTarget } = resolveRealPath(absTarget);

  const blockedSet = new Set<string>(
    getHardcodedBlockedPaths({
      homeDir: options.homeDir,
      repoRoot: options.repoRoot,
      configPath: options.configPath,
      dataDir: options.dataDir,
    }),
  );

  for (const extra of options.extraBlockedDirs ?? []) {
    if (typeof extra === 'string' && extra.trim() !== '') {
      addResolvedCandidate(blockedSet, extra);
    }
  }

  for (const blocked of blockedSet) {
    if (isPathWithin(realTarget, blocked, platform) || isPathWithin(absTarget, blocked, platform)) {
      throw new WorkspaceGuardError(
        'BLOCKED_SENSITIVE_PATH',
        targetPath,
        `Access denied: "${targetPath}" falls inside a protected credential/config path`,
      );
    }
  }

  for (const rawRoot of roots) {
    if (typeof rawRoot !== 'string' || rawRoot.trim() === '') continue;
    let realRoot: string;
    try {
      realRoot = resolveRealPath(rawRoot).realPath;
    } catch {
      continue;
    }
    if (isPathWithin(realTarget, realRoot, platform)) {
      return realTarget;
    }
  }

  const validRoots = roots.filter((r) => typeof r === 'string' && r.trim() !== '');
  throw new WorkspaceGuardError(
    'OUTSIDE_WORKSPACE',
    targetPath,
    `Access denied: "${targetPath}" is outside configured workspaceRoots. Configured workspaceRoots: [${validRoots.join(', ')}]`,
  );
}
