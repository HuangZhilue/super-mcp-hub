import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { z } from 'zod';
import {
  errorResult,
  formatZodError,
  MAX_TEXT_OUTPUT_BYTES,
  textResult,
  type DevToolsRuntime,
  type McpContentBlock,
  type RegisteredTool,
  type ToolCallResult,
} from './tool.util.js';
import {
  DEFAULT_IMAGE_MAX_WIDTH,
  DEFAULT_IMAGE_QUALITY,
  DEFAULT_IMAGE_TARGET_BYTES,
  MAX_BASE64_TEXT_TARGET_BYTES,
  MAX_RAW_IMAGE_BYTES,
  processImageFile,
} from './image.util.js';
import { assertInWorkspace } from './workspace.guard.js';

export const IGNORED_DIR_NAMES = new Set(['node_modules', '.git', 'dist']);
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_READ_LINES = 300;
export const DEFAULT_READ_LINES = 250;
export const MAX_BATCH_ITEMS = 10;
export const MAX_SEARCH_MATCHES = 80;
export const MAX_NODE_SEARCH_FILE_BYTES = 2 * 1024 * 1024;

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

export interface FileToolsOptions {
  /** Override ripgrep binary (useful for testing pure-Node fallback). */
  rgBinary?: string;
  /** Override Python binary for image processing (useful for testing fallback). */
  pythonBinary?: string;
}

function guardWorkspacePath(runtime: DevToolsRuntime, targetPath: string): string {
  const config = runtime.getConfig();
  return assertInWorkspace(targetPath, config.workspaceRoots, {
    extraBlockedDirs: runtime.extraBlockedDirs,
    homeDir: runtime.homeDir,
    repoRoot: runtime.repoRoot,
    configPath: runtime.env.configPath,
    dataDir: runtime.env.dataDir,
  });
}

function writeFileAtomicSync(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const tmpPath = path.join(dir, `.${base}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, 'w');
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }

  try {
    fs.renameSync(tmpPath, targetPath);
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      /* ignore */
    }
    throw error;
  }
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/* fs_list                                                                    */
/* -------------------------------------------------------------------------- */

const workspaceListSchema = z.object({});

function checkIsGitRepo(dirPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', dirPath, 'rev-parse', '--is-inside-work-tree'],
      { windowsHide: true, timeout: 4_000, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve(false);
          return;
        }
        resolve(stdout.trim() === 'true');
      },
    );
  });
}

const fsListSchema = z.object({
  dirPath: z.string().optional(),
  maxDepth: z.number().int().min(1).max(10).default(2),
});

function buildDirectoryTree(
  runtime: DevToolsRuntime,
  dirPath: string,
  depth: number,
  maxDepth: number,
  indent: string,
  lines: string[],
  maxLines = 800,
): void {
  if (depth > maxDepth || lines.length >= maxLines) return;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (error) {
    lines.push(`${indent}[error reading dir: ${error instanceof Error ? error.message : String(error)}]`);
    return;
  }

  const dirs: fs.Dirent[] = [];
  const files: fs.Dirent[] = [];
  for (const entry of entries) {
    if (IGNORED_DIR_NAMES.has(entry.name)) continue;
    const childAbs = path.join(dirPath, entry.name);
    let childReal: string;
    try {
      childReal = guardWorkspacePath(runtime, childAbs);
    } catch {
      // Skip symlinks or nested entries that point outside workspace or into blocked dirs.
      continue;
    }

    let isDir = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      try {
        isDir = fs.statSync(childReal).isDirectory();
      } catch {
        continue;
      }
    }

    if (isDir) {
      dirs.push(entry);
    } else {
      files.push(entry);
    }
  }

  dirs.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));

  for (const dir of dirs) {
    if (lines.length >= maxLines) {
      lines.push(`${indent}...[entry limit reached]`);
      return;
    }
    lines.push(`${indent}${dir.name}/`);
    if (depth < maxDepth) {
      const childReal = guardWorkspacePath(runtime, path.join(dirPath, dir.name));
      buildDirectoryTree(runtime, childReal, depth + 1, maxDepth, `${indent}  `, lines, maxLines);
    }
  }

  for (const file of files) {
    if (lines.length >= maxLines) {
      lines.push(`${indent}...[entry limit reached]`);
      return;
    }
    lines.push(`${indent}${file.name}`);
  }
}

/* -------------------------------------------------------------------------- */
/* fs_read & fs_batch_read                                                    */
/* -------------------------------------------------------------------------- */

const fsReadSchema = z.object({
  filePath: z.string().min(1),
  startLine: z.number().int().min(1).default(1),
  endLine: z.number().int().min(1).optional(),
});

const fsReadImageSchema = z
  .object({
    filePath: z.string().min(1),
    mode: z.enum(['both', 'base64_text', 'mcp_image']).default('both'),
    maxWidth: z.number().int().min(64).max(2048).default(DEFAULT_IMAGE_MAX_WIDTH),
    quality: z.number().int().min(10).max(95).default(DEFAULT_IMAGE_QUALITY),
    format: z.enum(['jpeg', 'webp', 'png']).default('jpeg'),
    targetMaxBytes: z
      .number()
      .int()
      .min(4096)
      .max(MAX_IMAGE_BYTES)
      .default(DEFAULT_IMAGE_TARGET_BYTES),
    grid: z
      .object({
        cols: z.number().int().min(1).max(6),
        rows: z.number().int().min(1).max(6),
        index: z.number().int().min(1).max(36),
      })
      .optional(),
    cropRatio: z
      .object({
        x: z.number().min(0).max(1),
        y: z.number().min(0).max(1),
        w: z.number().gt(0).max(1),
        h: z.number().gt(0).max(1),
      })
      .optional(),
  })
  .superRefine((val, ctx) => {
    if (val.grid && val.cropRatio) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide either grid or cropRatio, not both',
      });
    }
    if (val.grid && val.grid.index > val.grid.cols * val.grid.rows) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['grid', 'index'],
        message: `grid.index (${val.grid.index}) must be <= cols * rows (${val.grid.cols * val.grid.rows})`,
      });
    }
    if (val.cropRatio && val.cropRatio.x + val.cropRatio.w > 1.0001) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['cropRatio', 'w'],
        message: 'cropRatio.x + cropRatio.w must be <= 1',
      });
    }
    if (val.cropRatio && val.cropRatio.y + val.cropRatio.h > 1.0001) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['cropRatio', 'h'],
        message: 'cropRatio.y + cropRatio.h must be <= 1',
      });
    }
    if (
      (val.mode === 'base64_text' || val.mode === 'both') &&
      val.targetMaxBytes > MAX_BASE64_TEXT_TARGET_BYTES
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['targetMaxBytes'],
        message: `targetMaxBytes (${val.targetMaxBytes}) exceeds ${MAX_BASE64_TEXT_TARGET_BYTES} bytes safe limit for ${val.mode} mode (use mode="mcp_image" for larger payloads)`,
      });
    }
  });

function readTextSnippet(
  runtime: DevToolsRuntime,
  filePath: string,
  startLine: number,
  endLine?: number,
): { header: string; body: string } {
  const realPath = guardWorkspacePath(runtime, filePath);
  const stat = fs.statSync(realPath);
  if (!stat.isFile()) {
    throw new Error(`Not a regular file: ${filePath}`);
  }

  const ext = path.extname(realPath).toLowerCase();
  if (ext in IMAGE_MIME_BY_EXT) {
    throw new Error('Image file cannot be read as text; call fs_read directly for image content');
  }

  const buf = fs.readFileSync(realPath);
  if (isBinaryBuffer(buf)) {
    throw new Error(`Binary file cannot be read as UTF-8 text: ${filePath}`);
  }

  const text = buf.toString('utf8');
  const allLines = text === '' ? [''] : text.split(/\r?\n/);
  const totalLines = allLines.length;

  const requestedEnd = endLine ?? startLine + DEFAULT_READ_LINES - 1;
  if (requestedEnd < startLine) {
    throw new Error(`endLine (${requestedEnd}) must be >= startLine (${startLine})`);
  }

  if (startLine > totalLines) {
    return {
      header: `File: ${realPath} (lines ${startLine}-${startLine} of ${totalLines}; past EOF)`,
      body: '',
    };
  }

  const clampedEnd = Math.min(totalLines, requestedEnd, startLine + MAX_READ_LINES - 1);
  const width = String(clampedEnd).length;
  const numbered: string[] = [];
  for (let lineNo = startLine; lineNo <= clampedEnd; lineNo++) {
    const content = allLines[lineNo - 1] ?? '';
    numbered.push(`${String(lineNo).padStart(width, ' ')}| ${content}`);
  }

  const truncatedNotice =
    requestedEnd > clampedEnd && clampedEnd < totalLines
      ? ` [clamped to ${MAX_READ_LINES} lines]`
      : '';
  return {
    header: `File: ${realPath} (lines ${startLine}-${clampedEnd} of ${totalLines})${truncatedNotice}`,
    body: numbered.join('\n'),
  };
}

function readFileForTool(
  runtime: DevToolsRuntime,
  filePath: string,
  startLine: number,
  endLine?: number,
): ToolCallResult {
  const realPath = guardWorkspacePath(runtime, filePath);
  const stat = fs.statSync(realPath);
  if (!stat.isFile()) {
    return errorResult(`Target is not a regular file: ${filePath}`);
  }

  const ext = path.extname(realPath).toLowerCase();
  const mimeType = IMAGE_MIME_BY_EXT[ext];
  if (mimeType) {
    if (stat.size > MAX_IMAGE_BYTES) {
      return errorResult(
        `Image file "${filePath}" is ${stat.size} bytes, exceeding the 5MB (${MAX_IMAGE_BYTES} bytes) inline limit`,
      );
    }
    const buf = fs.readFileSync(realPath);
    return {
      content: [
        {
          type: 'image',
          data: buf.toString('base64'),
          mimeType,
        },
      ],
    };
  }

  const { header, body } = readTextSnippet(runtime, filePath, startLine, endLine);
  return textResult(body ? `${header}\n${body}` : header);
}

const fsBatchReadSchema = z.object({
  items: z
    .array(
      z.object({
        filePath: z.string().min(1),
        startLine: z.number().int().min(1).default(1),
        endLine: z.number().int().min(1).optional(),
      }),
    )
    .min(1)
    .max(MAX_BATCH_ITEMS),
});

/* -------------------------------------------------------------------------- */
/* fs_search                                                                  */
/* -------------------------------------------------------------------------- */

const fsSearchSchema = z.object({
  query: z.string().min(1),
  dirPath: z.string().min(1),
  glob: z.string().min(1).optional(),
  isRegex: z.boolean().default(false),
});

export interface SearchMatch {
  filePath: string;
  lineNumber: number;
  lineText: string;
}

function globToRegExp(globPattern: string): RegExp {
  const normalized = globPattern.replace(/\\/g, '/');
  let regexStr = '^';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 2;
        } else {
          regexStr += '.*';
          i += 1;
        }
      } else {
        regexStr += '[^/]*';
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
  }
  regexStr += '$';
  return new RegExp(regexStr);
}

function matchesGlob(relPosixPath: string, globPattern?: string): boolean {
  if (!globPattern) return true;
  const matcher = globToRegExp(globPattern);
  const target = globPattern.includes('/') || globPattern.includes('\\')
    ? relPosixPath
    : path.posix.basename(relPosixPath);
  return matcher.test(target);
}

/**
 * Pure-Node recursive directory search fallback used when `rg` is unavailable.
 * Respects `IGNORED_DIR_NAMES`, `guardWorkspacePath`, glob filters, and 80-match cap.
 */
export function searchDirectoryNode(
  runtime: DevToolsRuntime,
  rootRealDir: string,
  query: string,
  options: { glob?: string; isRegex?: boolean; maxMatches?: number } = {},
): SearchMatch[] {
  const maxMatches = options.maxMatches ?? MAX_SEARCH_MATCHES;
  const regex = options.isRegex ? new RegExp(query) : undefined;
  const matches: SearchMatch[] = [];

  const walk = (currentDir: string): void => {
    if (matches.length >= maxMatches) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (matches.length >= maxMatches) return;
      if (IGNORED_DIR_NAMES.has(entry.name)) continue;

      const childAbs = path.join(currentDir, entry.name);
      let childReal: string;
      try {
        childReal = guardWorkspacePath(runtime, childAbs);
      } catch {
        continue;
      }

      let stat: fs.Stats;
      try {
        stat = fs.statSync(childReal);
      } catch {
        continue;
      }

      if (stat.isDirectory()) {
        walk(childReal);
        continue;
      }
      if (!stat.isFile() || stat.size > MAX_NODE_SEARCH_FILE_BYTES) {
        continue;
      }

      const relPosix = path.relative(rootRealDir, childReal).replace(/\\/g, '/');
      if (!matchesGlob(relPosix, options.glob)) {
        continue;
      }

      let buf: Buffer;
      try {
        buf = fs.readFileSync(childReal);
      } catch {
        continue;
      }
      if (isBinaryBuffer(buf)) continue;

      const lines = buf.toString('utf8').split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx++) {
        const lineText = lines[idx]!;
        const hit = regex ? regex.test(lineText) : lineText.includes(query);
        if (hit) {
          matches.push({
            filePath: relPosix,
            lineNumber: idx + 1,
            lineText,
          });
          if (matches.length >= maxMatches) return;
        }
      }
    }
  };

  walk(rootRealDir);
  return matches;
}

function runRipgrep(
  rgBinary: string,
  args: string[],
): Promise<{ stdout: string; stderr: string; exitCode: number; notFound: boolean }> {
  return new Promise((resolve, reject) => {
    execFile(
      rgBinary,
      args,
      { windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout: stdout ?? '', stderr: stderr ?? '', exitCode: 0, notFound: false });
          return;
        }
        const errObj = error as NodeJS.ErrnoException & { code?: number | string };
        if (errObj.code === 'ENOENT') {
          resolve({ stdout: '', stderr: '', exitCode: -1, notFound: true });
          return;
        }
        if (typeof errObj.code === 'number') {
          resolve({
            stdout: stdout ?? '',
            stderr: stderr ?? '',
            exitCode: errObj.code,
            notFound: false,
          });
          return;
        }
        reject(error);
      },
    );
  });
}

async function searchWithRgOrFallback(
  runtime: DevToolsRuntime,
  realDir: string,
  params: z.infer<typeof fsSearchSchema>,
  rgBinary: string,
): Promise<{ matches: SearchMatch[]; usedFallback: boolean; errorMessage?: string }> {
  if (params.isRegex) {
    try {
      new RegExp(params.query);
    } catch (error) {
      return {
        matches: [],
        usedFallback: false,
        errorMessage: `Invalid regex "${params.query}": ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  const rgArgs = [
    '--json',
    '--no-heading',
    '--line-number',
    '--max-count',
    String(MAX_SEARCH_MATCHES),
    ...(params.isRegex ? [] : ['--fixed-strings']),
    ...(params.glob ? ['--glob', params.glob] : []),
    '--glob',
    '!.git/**',
    '--glob',
    '!node_modules/**',
    '--glob',
    '!dist/**',
    '--',
    params.query,
    realDir,
  ];

  const res = await runRipgrep(rgBinary, rgArgs);
  if (res.notFound) {
    return {
      matches: searchDirectoryNode(runtime, realDir, params.query, {
        glob: params.glob,
        isRegex: params.isRegex,
      }),
      usedFallback: true,
    };
  }

  if (res.exitCode === 2) {
    return {
      matches: [],
      usedFallback: false,
      errorMessage: res.stderr.trim() || `ripgrep failed with exit code 2`,
    };
  }

  const matches: SearchMatch[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let parsed: {
      type?: string;
      data?: {
        path?: { text?: string };
        line_number?: number;
        lines?: { text?: string };
      };
    };
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (parsed.type !== 'match' || !parsed.data) continue;
    const rawFile = parsed.data.path?.text;
    const lineNumber = parsed.data.line_number;
    const lineText = (parsed.data.lines?.text ?? '').replace(/\r?\n$/, '');
    if (!rawFile || typeof lineNumber !== 'number') continue;

    const absFile = path.isAbsolute(rawFile) ? rawFile : path.resolve(realDir, rawFile);
    let guarded: string;
    try {
      guarded = guardWorkspacePath(runtime, absFile);
    } catch {
      continue;
    }
    const relPosix = path.relative(realDir, guarded).replace(/\\/g, '/');
    matches.push({ filePath: relPosix, lineNumber, lineText });
    if (matches.length >= MAX_SEARCH_MATCHES) break;
  }

  return { matches, usedFallback: false };
}

/* -------------------------------------------------------------------------- */
/* fs_edit                                                                    */
/* -------------------------------------------------------------------------- */

const editPatchSchema = z.object({
  oldText: z.string().min(1),
  newText: z.string(),
  expectedCount: z.number().int().min(1).default(1),
});

const fsEditSchema = z
  .object({
    filePath: z.string().min(1),
    oldText: z.string().min(1).optional(),
    newText: z.string().optional(),
    edits: z.array(editPatchSchema).min(1).optional(),
    createReviewLink: z.boolean().default(false),
  })
  .superRefine((val, ctx) => {
    const hasSingle = val.oldText !== undefined || val.newText !== undefined;
    const hasBatch = val.edits !== undefined;
    if (!hasSingle && !hasBatch) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide either oldText+newText or non-empty edits array',
      });
    }
    if (hasSingle && (val.oldText === undefined || val.newText === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Both oldText and newText are required for single-patch mode',
      });
    }
  });

function findAllOccurrences(haystack: string, needle: string): number[] {
  const offsets: number[] = [];
  let fromIndex = 0;
  while (fromIndex <= haystack.length) {
    const idx = haystack.indexOf(needle, fromIndex);
    if (idx === -1) break;
    offsets.push(idx);
    fromIndex = idx + Math.max(1, needle.length);
  }
  return offsets;
}

function lineNumberAtOffset(content: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < content.length; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
}

function findCandidateHintLine(content: string, oldText: string): number | undefined {
  const firstNonEmpty = oldText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length >= 3);
  if (!firstNonEmpty) return undefined;

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.includes(firstNonEmpty)) {
      return i + 1;
    }
  }
  return undefined;
}

/* -------------------------------------------------------------------------- */
/* fs_write_new                                                               */
/* -------------------------------------------------------------------------- */

const fsWriteNewSchema = z.object({
  filePath: z.string().min(1),
  content: z.string(),
  overwrite: z.boolean().default(false),
});

/* -------------------------------------------------------------------------- */
/* Factory                                                                    */
/* -------------------------------------------------------------------------- */

export function createFileTools(
  runtime: DevToolsRuntime,
  options: FileToolsOptions = {},
): RegisteredTool[] {
  const rgBinary = options.rgBinary ?? 'rg';

  const workspaceListTool: RegisteredTool = {
    name: 'workspace_list',
    description:
      'List all configured workspaceRoots, reporting whether each directory exists, whether it is a Git repository, and whether AGENTS.md or GEMINI.md instruction files are present.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      title: 'List Workspaces',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async (args) => {
      const parsed = workspaceListSchema.safeParse(args ?? {});
      if (!parsed.success) return errorResult(formatZodError(parsed.error));

      const roots = runtime.getConfig().workspaceRoots;
      if (roots.length === 0) {
        return textResult(
          JSON.stringify(
            {
              total: 0,
              workspaceRoots: [],
              hint: 'No workspaceRoots configured. Add project directories in the Admin console.',
            },
            null,
            2,
          ),
        );
      }

      const entries = await Promise.all(
        roots.map(async (configuredPath) => {
          let exists = false;
          let isGitRepo = false;
          let hasAgentsMd = false;
          let hasGeminiMd = false;
          const instructionFiles: string[] = [];

          try {
            const realPath = guardWorkspacePath(runtime, configuredPath);
            const stat = fs.statSync(realPath);
            if (stat.isDirectory()) {
              exists = true;
              isGitRepo = await checkIsGitRepo(realPath);
              for (const guide of ['AGENTS.md', 'GEMINI.md'] as const) {
                const guidePath = path.join(realPath, guide);
                try {
                  if (fs.statSync(guidePath).isFile()) {
                    if (guide === 'AGENTS.md') hasAgentsMd = true;
                    if (guide === 'GEMINI.md') hasGeminiMd = true;
                    instructionFiles.push(guidePath);
                  }
                } catch {
                  /* guide file absent */
                }
              }
            }
          } catch {
            exists = false;
          }

          return {
            path: configuredPath,
            exists,
            isGitRepo,
            hasAgentsMd,
            hasGeminiMd,
            instructionFiles,
          };
        }),
      );

      return textResult(
        JSON.stringify(
          {
            total: entries.length,
            workspaceRoots: entries,
          },
          null,
          2,
        ),
      );
    },
  };

  const fsListTool: RegisteredTool = {
    name: 'fs_list',
    description:
      'List files and subdirectories inside a workspace directory up to maxDepth (automatically ignoring node_modules, .git, and dist). If dirPath is omitted, empty, or ".", automatically uses the sole configured workspaceRoot or returns the list of configured workspaceRoots.',
    inputSchema: {
      type: 'object',
      properties: {
        dirPath: {
          type: 'string',
          description:
            'Target directory path within workspaceRoots. Omit or pass "." to inspect the configured workspace root(s).',
        },
        maxDepth: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          default: 2,
          description: 'Maximum recursion depth (default 2).',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'List Directory Tree',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: (args) => {
      const parsed = fsListSchema.safeParse(args ?? {});
      if (!parsed.success) return errorResult(formatZodError(parsed.error));

      const { dirPath, maxDepth } = parsed.data;
      const trimmedDir = dirPath?.trim() ?? '';
      const isDefaultRootRequest =
        trimmedDir === '' || trimmedDir === '.' || trimmedDir === './' || trimmedDir === '.\\';

      let targetDir = trimmedDir;
      if (isDefaultRootRequest) {
        const roots = runtime
          .getConfig()
          .workspaceRoots.filter((r) => typeof r === 'string' && r.trim() !== '');
        if (roots.length === 0) {
          return errorResult(
            'No workspaceRoots are configured; add a project directory in the Admin console.',
          );
        }
        if (roots.length > 1) {
          return textResult(
            [
              `Multiple workspaceRoots (${roots.length}) are configured. Pass one of these absolute paths as dirPath:`,
              ...roots.map((r) => `- ${r}`),
            ].join('\n'),
          );
        }
        targetDir = roots[0]!;
      }

      try {
        const realDir = guardWorkspacePath(runtime, targetDir);
        const stat = fs.statSync(realDir);
        if (!stat.isDirectory()) {
          return errorResult(`Target is not a directory: ${targetDir}`);
        }
        const lines: string[] = [`${realDir}/`];
        buildDirectoryTree(runtime, realDir, 1, maxDepth, '  ', lines);
        return textResult(lines.join('\n'));
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  };

  const fsReadTool: RegisteredTool = {
    name: 'fs_read',
    description:
      'Read a text file with 1-based line numbers (max 300 lines per call), or read a <=5MB .png/.jpg/.jpeg/.webp image as an inline MCP image block.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Target file path within workspaceRoots.' },
        startLine: { type: 'integer', minimum: 1, default: 1 },
        endLine: { type: 'integer', minimum: 1 },
      },
      required: ['filePath'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Read File or Image',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: (args) => {
      const parsed = fsReadSchema.safeParse(args);
      if (!parsed.success) return errorResult(formatZodError(parsed.error));

      const { filePath, startLine, endLine } = parsed.data;
      try {
        return readFileForTool(runtime, filePath, startLine, endLine);
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  };

  const fsBatchReadTool: RegisteredTool = {
    name: 'fs_batch_read',
    description:
      'Concurrently read up to 10 text file snippets in a single MCP call; per-file errors are isolated so remaining files still return.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_BATCH_ITEMS,
          items: {
            type: 'object',
            properties: {
              filePath: { type: 'string' },
              startLine: { type: 'integer', minimum: 1, default: 1 },
              endLine: { type: 'integer', minimum: 1 },
            },
            required: ['filePath'],
            additionalProperties: false,
          },
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Batch Read Files',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async (args) => {
      const parsed = fsBatchReadSchema.safeParse(args);
      if (!parsed.success) return errorResult(formatZodError(parsed.error));

      const sections = await Promise.all(
        parsed.data.items.map(async (item) => {
          try {
            const { header, body } = readTextSnippet(
              runtime,
              item.filePath,
              item.startLine,
              item.endLine,
            );
            return body ? `=== ${header} ===\n${body}` : `=== ${header} ===`;
          } catch (error) {
            return `=== [ERROR] ${item.filePath} ===\n${error instanceof Error ? error.message : String(error)}`;
          }
        }),
      );

      return textResult(sections.join('\n\n'));
    },
  };

  const fsSearchTool: RegisteredTool = {
    name: 'fs_search',
    description:
      'Search code in a workspace directory (uses ripgrep when available, falling back to pure Node search), returning up to 80 matches.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Literal text or regex pattern to search for.' },
        dirPath: { type: 'string', description: 'Directory path within workspaceRoots.' },
        glob: { type: 'string', description: 'Optional glob filter, e.g. "*.ts" or "src/**/*.ts".' },
        isRegex: { type: 'boolean', default: false },
      },
      required: ['query', 'dirPath'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Search Workspace Files',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async (args) => {
      const parsed = fsSearchSchema.safeParse(args);
      if (!parsed.success) return errorResult(formatZodError(parsed.error));

      const params = parsed.data;
      try {
        const realDir = guardWorkspacePath(runtime, params.dirPath);
        const stat = fs.statSync(realDir);
        if (!stat.isDirectory()) {
          return errorResult(`Target is not a directory: ${params.dirPath}`);
        }

        const result = await searchWithRgOrFallback(runtime, realDir, params, rgBinary);
        if (result.errorMessage) {
          return errorResult(result.errorMessage);
        }
        if (result.matches.length === 0) {
          return textResult(`No matches found for "${params.query}" in ${realDir}.`);
        }

        const formatted = result.matches
          .map((m) => `${m.filePath}:${m.lineNumber}: ${m.lineText}`)
          .join('\n');
        const header = `Found ${result.matches.length}${result.matches.length >= MAX_SEARCH_MATCHES ? '+' : ''} match(es)${result.usedFallback ? ' (node fallback)' : ''}:`;
        return textResult(`${header}\n${formatted}`);
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  };

  const fsEditTool: RegisteredTool = {
    name: 'fs_edit',
    description:
      'Atomically apply a single replacement (oldText/newText) or multiple patches (edits[]) to one file. All patches must match expectedCount before writing; returns a Unified Diff.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string' },
        oldText: { type: 'string' },
        newText: { type: 'string' },
        edits: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              oldText: { type: 'string' },
              newText: { type: 'string' },
              expectedCount: { type: 'integer', minimum: 1, default: 1 },
            },
            required: ['oldText', 'newText'],
            additionalProperties: false,
          },
        },
        createReviewLink: { type: 'boolean', default: false },
      },
      required: ['filePath'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Atomic File Patch',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    handler: async (args) => {
      const parsed = fsEditSchema.safeParse(args);
      if (!parsed.success) return errorResult(formatZodError(parsed.error));

      const { filePath, oldText, newText, edits, createReviewLink } = parsed.data;
      try {
        const realPath = guardWorkspacePath(runtime, filePath);
        const stat = fs.statSync(realPath);
        if (!stat.isFile()) {
          return errorResult(`Target is not a regular file: ${filePath}`);
        }

        const buf = fs.readFileSync(realPath);
        if (isBinaryBuffer(buf)) {
          return errorResult(`Cannot patch binary file: ${filePath}`);
        }

        const originalContent = buf.toString('utf8');
        const patches =
          edits ?? [{ oldText: oldText!, newText: newText!, expectedCount: 1 }];

        let workingContent = originalContent;
        for (let i = 0; i < patches.length; i++) {
          const patch = patches[i]!;
          let effectiveOld = patch.oldText;
          let effectiveNew = patch.newText;
          let offsets = findAllOccurrences(workingContent, effectiveOld);

          if (
            offsets.length === 0 &&
            workingContent.includes('\r\n') &&
            !effectiveOld.includes('\r\n') &&
            effectiveOld.includes('\n')
          ) {
            const crlfOld = effectiveOld.replace(/\n/g, '\r\n');
            const crlfOffsets = findAllOccurrences(workingContent, crlfOld);
            if (crlfOffsets.length > 0) {
              effectiveOld = crlfOld;
              effectiveNew = effectiveNew.includes('\r\n')
                ? effectiveNew
                : effectiveNew.replace(/\n/g, '\r\n');
              offsets = crlfOffsets;
            }
          }

          if (offsets.length !== patch.expectedCount) {
            const linesList = offsets.map((off) => lineNumberAtOffset(workingContent, off));
            const hintLine =
              offsets.length === 0 ? findCandidateHintLine(workingContent, patch.oldText) : undefined;
            const detail =
              offsets.length === 0
                ? hintLine !== undefined
                  ? `0 matches found (closest candidate snippet near line ${hintLine})`
                  : '0 matches found'
                : `${offsets.length} matches found at lines [${linesList.join(', ')}]`;
            return errorResult(
              `Atomic edit aborted (file unchanged): patch #${i + 1} expected ${patch.expectedCount} match(es), but ${detail}.`,
            );
          }

          workingContent = workingContent.split(effectiveOld).join(effectiveNew);
        }

        writeFileAtomicSync(realPath, workingContent);

        const baseName = path.basename(realPath);
        const diffText = createTwoFilesPatch(
          baseName,
          baseName,
          originalContent,
          workingContent,
          'before',
          'after',
        );

        let reviewNote = '';
        if (createReviewLink && runtime.createReviewLink) {
          const reviewUrl = await runtime.createReviewLink({
            source: 'fs_edit',
            filePath: realPath,
            diffText,
            meta: { beforeText: originalContent, afterText: workingContent },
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

  const fsWriteNewTool: RegisteredTool = {
    name: 'fs_write_new',
    description:
      'Create a new file inside workspaceRoots (creating parent directories if needed). Fails if the file already exists unless overwrite=true.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string' },
        content: { type: 'string' },
        overwrite: { type: 'boolean', default: false },
      },
      required: ['filePath', 'content'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Write New File',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    handler: (args) => {
      const parsed = fsWriteNewSchema.safeParse(args);
      if (!parsed.success) return errorResult(formatZodError(parsed.error));

      const { filePath, content, overwrite } = parsed.data;
      try {
        const realPath = guardWorkspacePath(runtime, filePath);

        if (fs.existsSync(realPath)) {
          const stat = fs.statSync(realPath);
          if (stat.isDirectory()) {
            return errorResult(`Cannot overwrite directory: ${filePath}`);
          }
          if (!overwrite) {
            return errorResult(
              `File already exists: ${realPath}. Pass overwrite=true or use fs_edit instead.`,
            );
          }
        }

        fs.mkdirSync(path.dirname(realPath), { recursive: true });
        const recheckedPath = guardWorkspacePath(runtime, realPath);
        writeFileAtomicSync(recheckedPath, content);

        return textResult(
          `Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${recheckedPath}`,
        );
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  };

  const fsReadImageTool: RegisteredTool = {
    name: 'fs_read_image',
    description:
      `Read a local image (<= ${Math.round(MAX_RAW_IMAGE_BYTES / (1024 * 1024))}MB) with automatic resizing, optional storyboard grid/region cropping, and adaptive compression to fit inside a single MCP response. Supports mode="both" (default: compact data-URI text + MCP image block), "base64_text" (ideal for text-only Remote MCP bridges), or "mcp_image".`,
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Target image file path within workspaceRoots.' },
        mode: {
          type: 'string',
          enum: ['both', 'base64_text', 'mcp_image'],
          default: 'both',
          description:
            'Output mode: "both" (default, metadata + data URI text + MCP image block), "base64_text" (text-only single-call data URI), or "mcp_image" (metadata text + MCP image block).',
        },
        maxWidth: {
          type: 'integer',
          minimum: 64,
          maximum: 2048,
          default: DEFAULT_IMAGE_MAX_WIDTH,
          description: 'Maximum output width in pixels (default 960).',
        },
        quality: {
          type: 'integer',
          minimum: 10,
          maximum: 95,
          default: DEFAULT_IMAGE_QUALITY,
          description: 'Initial JPEG/WebP quality (default 78; keeps q>=48 before downscaling to avoid block artifacts).',
        },
        format: {
          type: 'string',
          enum: ['jpeg', 'webp', 'png'],
          default: 'jpeg',
          description: 'Output image format (default "jpeg").',
        },
        targetMaxBytes: {
          type: 'integer',
          minimum: 4096,
          maximum: MAX_IMAGE_BYTES,
          default: DEFAULT_IMAGE_TARGET_BYTES,
          description: `Target max encoded binary size in bytes (default ${DEFAULT_IMAGE_TARGET_BYTES}; max ${MAX_BASE64_TEXT_TARGET_BYTES} for base64_text/both).`,
        },
        grid: {
          type: 'object',
          description: 'Optional storyboard grid cell crop (1-based index, left-to-right, top-to-bottom).',
          properties: {
            cols: { type: 'integer', minimum: 1, maximum: 6 },
            rows: { type: 'integer', minimum: 1, maximum: 6 },
            index: { type: 'integer', minimum: 1, maximum: 36 },
          },
          required: ['cols', 'rows', 'index'],
          additionalProperties: false,
        },
        cropRatio: {
          type: 'object',
          description: 'Optional normalized crop box (0..1 ratios) to zoom into a specific region.',
          properties: {
            x: { type: 'number', minimum: 0, maximum: 1 },
            y: { type: 'number', minimum: 0, maximum: 1 },
            w: { type: 'number', exclusiveMinimum: 0, maximum: 1 },
            h: { type: 'number', exclusiveMinimum: 0, maximum: 1 },
          },
          required: ['x', 'y', 'w', 'h'],
          additionalProperties: false,
        },
      },
      required: ['filePath'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Read Optimized Image',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async (args) => {
      const parsed = fsReadImageSchema.safeParse(args);
      if (!parsed.success) return errorResult(formatZodError(parsed.error));

      const { filePath, mode, maxWidth, quality, format, targetMaxBytes, grid, cropRatio } =
        parsed.data;
      try {
        const realPath = guardWorkspacePath(runtime, filePath);
        const processed = await processImageFile(realPath, {
          maxWidth,
          quality,
          format,
          targetMaxBytes,
          ...(grid ? { grid } : {}),
          ...(cropRatio ? { cropRatio } : {}),
          ...(options.pythonBinary ? { pythonBinary: options.pythonBinary } : {}),
        });

        const dimText =
          processed.originalWidth !== undefined &&
          processed.originalHeight !== undefined &&
          processed.outputWidth !== undefined &&
          processed.outputHeight !== undefined
            ? `${processed.originalWidth}x${processed.originalHeight} -> ${processed.outputWidth}x${processed.outputHeight}`
            : 'dimensions=unknown';
        const qText = processed.qualityUsed !== undefined ? `, q=${processed.qualityUsed}` : '';
        const header = [
          `File: ${realPath}`,
          `Image: ${dimText} (${processed.mimeType}, ${processed.originalBytes}B -> ${processed.outputBytes}B, processor=${processed.processor}, cropped=${processed.cropped}${qText})`,
        ].join('\n');

        const content: McpContentBlock[] = [];
        if (mode === 'base64_text' || mode === 'both') {
          const textPayload = `${header}\ndata:${processed.mimeType};base64,${processed.base64}`;
          const payloadBytes = Buffer.byteLength(textPayload, 'utf8');
          if (payloadBytes > MAX_TEXT_OUTPUT_BYTES) {
            return errorResult(
              `Encoded image text payload (${payloadBytes} bytes) exceeds ${MAX_TEXT_OUTPUT_BYTES} byte limit; lower targetMaxBytes or maxWidth, or use mode="mcp_image".`,
            );
          }
          content.push({ type: 'text', text: textPayload });
        } else {
          content.push({ type: 'text', text: header });
        }

        if (mode === 'mcp_image' || mode === 'both') {
          content.push({
            type: 'image',
            data: processed.base64,
            mimeType: processed.mimeType,
          });
        }

        return { content };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  };

  return [
    workspaceListTool,
    fsListTool,
    fsReadTool,
    fsReadImageTool,
    fsBatchReadTool,
    fsSearchTool,
    fsEditTool,
    fsWriteNewTool,
  ];
}
