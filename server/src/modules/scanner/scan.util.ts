/**
 * Read-only filesystem helpers shared by every discovery adapter.
 *
 * Nothing in this file ever writes, renames, chmods or deletes a scanned file —
 * AGENTS.md §2.5 mandates strictly read-only scanning of other tools' configs.
 */
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {
  parseMarkdownFrontmatter,
  type ParsedFrontmatter,
} from '../skills/skills.service.js';
import type {
  DiscoveredSkill,
  DiscoverySourceReport,
  PlaceholderRef,
  ScannerSourceApp,
} from './scanner.types.js';

const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_INDEX_DEPTH = 6;

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function isFile(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

export function isDirectory(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

/** Case-insensitive comparison helper for Windows-friendly path de-duplication. */
export function pathKey(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export interface ReadTextResult {
  ok: boolean;
  text?: string;
  status?: DiscoverySourceReport['status'];
  error?: string;
}

/** Reads a UTF-8 text file without ever mutating it. */
export function readTextFile(targetPath: string): ReadTextResult {
  if (!isFile(targetPath)) return { ok: false, status: 'missing', error: 'file does not exist' };
  try {
    const stat = fs.statSync(targetPath);
    if (stat.size > MAX_SOURCE_BYTES) {
      return {
        ok: false,
        status: 'unreadable',
        error: `file exceeds ${MAX_SOURCE_BYTES} bytes and is skipped`,
      };
    }
    return { ok: true, text: stripBom(fs.readFileSync(targetPath, 'utf8')) };
  } catch (error) {
    return {
      ok: false,
      status: 'unreadable',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface ParsedJsonFile {
  ok: boolean;
  data?: unknown;
  status: DiscoverySourceReport['status'];
  error?: string;
}

/**
 * Tolerant JSON parse. A corrupt file yields `status: 'invalid'` plus the parse
 * message instead of throwing, so one broken config never aborts a full scan.
 */
export function readJsonFile(targetPath: string): ParsedJsonFile {
  const read = readTextFile(targetPath);
  if (!read.ok || read.text === undefined) {
    return { ok: false, status: read.status ?? 'unreadable', ...(read.error ? { error: read.error } : {}) };
  }
  try {
    return { ok: true, data: JSON.parse(read.text), status: 'parsed' };
  } catch (error) {
    return {
      ok: false,
      status: 'invalid',
      error: `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** Tolerant YAML parse (Hermes `config.yaml`). */
export function readYamlFile(targetPath: string): ParsedJsonFile {
  const read = readTextFile(targetPath);
  if (!read.ok || read.text === undefined) {
    return { ok: false, status: read.status ?? 'unreadable', ...(read.error ? { error: read.error } : {}) };
  }
  try {
    return { ok: true, data: YAML.parse(read.text), status: 'parsed' };
  } catch (error) {
    return {
      ok: false,
      status: 'invalid',
      error: `invalid YAML: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `${input:token}` / `${env:API_KEY}` / `${workspaceFolder}` placeholders. */
const PLACEHOLDER_PATTERN = /\$\{([A-Za-z_][\w-]*):([^}]+)\}/g;

/**
 * Rewrites every `${env:KEY}` / `${input:KEY}` placeholder in a value tree.
 *
 * `resolveEnv` provides `${env:...}` values (process env / `.env`), `inputs`
 * provides `${input:...}` values typed by the user. Anything unresolved is
 * returned unchanged so callers can detect it afterwards.
 */
export function substitutePlaceholdersInTree(
  value: unknown,
  inputs: Record<string, string>,
  resolveEnv: (key: string) => string | undefined,
): unknown {
  const replaceInString = (text: string): string =>
    text.replace(PLACEHOLDER_PATTERN, (match, type: string, key: string) => {
      if (type === 'env') {
        const envValue = resolveEnv(key);
        return envValue === undefined ? match : envValue;
      }
      if (type === 'input') {
        const provided = inputs[key];
        return provided === undefined ? match : provided;
      }
      return match;
    });

  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') return replaceInString(node);
    if (Array.isArray(node)) return node.map(walk);
    if (isPlainObject(node)) {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(node)) out[key] = walk(item);
      return out;
    }
    return node;
  };

  return walk(value);
}

/**
 * Collects placeholders from a whole value tree, tagging each with its dot-path
 * so the console can highlight exactly which field needs manual input.
 */
export function collectPlaceholders(value: unknown, basePath = ''): PlaceholderRef[] {
  const found: PlaceholderRef[] = [];

  const visit = (node: unknown, currentPath: string): void => {
    if (typeof node === 'string') {
      PLACEHOLDER_PATTERN.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = PLACEHOLDER_PATTERN.exec(node)) !== null) {
        found.push({
          raw: match[0],
          type: match[1] ?? 'unknown',
          key: match[2] ?? '',
          path: currentPath,
        });
      }
      PLACEHOLDER_PATTERN.lastIndex = 0;
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => visit(item, `${currentPath}[${index}]`));
      return;
    }
    if (isPlainObject(node)) {
      for (const [key, item] of Object.entries(node)) {
        visit(item, currentPath === '' ? key : `${currentPath}.${key}`);
      }
    }
  };

  visit(value, basePath);
  return found;
}

/* -------------------------------------------------------------------------- */
/* MCP normalization                                                          */
/* -------------------------------------------------------------------------- */

export interface RawMcpEntryInput {
  sourceApp: ScannerSourceApp;
  sourcePath: string;
  serverId: string;
  /** Raw entry as it appears in the source file. */
  entry: unknown;
  /** Path prefix used for placeholder dot-paths, e.g. `mcpServers.github`. */
  placeholderBasePath?: string;
}

export interface NormalizedMcp {
  transport: 'stdio' | 'http';
  config: Record<string, unknown>;
  placeholders: PlaceholderRef[];
  parseError?: string;
}

function toStringArray(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (typeof value === 'string') return [value];
  return undefined;
}

function toStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isPlainObject(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === null || item === undefined) continue;
    out[key] = typeof item === 'string' ? item : String(item);
  }
  return out;
}

/**
 * Normalizes the wildly different MCP entry shapes (`command`+`args`, `url`,
 * `serverUrl`, string URLs) into the Hub's `externalMcps` shape, accepting both
 * `url` and `serverUrl` for HTTP servers.
 */
export function normalizeMcpEntry(input: RawMcpEntryInput): NormalizedMcp {
  const { entry } = input;
  const placeholderBasePath = input.placeholderBasePath ?? `mcpServers.${input.serverId}`;

  if (!isPlainObject(entry)) {
    if (typeof entry === 'string' && /^https?:\/\//i.test(entry.trim())) {
      const config: Record<string, unknown> = { transport: 'http', url: entry.trim(), headers: {} };
      const placeholders = collectPlaceholders(config, placeholderBasePath);
      return { transport: 'http', config, placeholders };
    }
    return {
      transport: 'stdio',
      config: {},
      placeholders: [],
      parseError: 'MCP entry is neither an object nor an http(s) URL string',
    };
  }

  const placeholders = collectPlaceholders(entry, placeholderBasePath);
  const rawUrl = typeof entry.url === 'string' ? entry.url : undefined;
  const rawServerUrl = typeof entry.serverUrl === 'string' ? entry.serverUrl : undefined;
  const headers = toStringRecord(entry.headers) ?? {};
  const explicitType = typeof entry.type === 'string' ? entry.type.toLowerCase() : undefined;

  const looksHttp =
    rawUrl !== undefined ||
    rawServerUrl !== undefined ||
    explicitType === 'http' ||
    explicitType === 'sse' ||
    explicitType === 'streamable-http';

  if (looksHttp) {
    const url = (rawUrl ?? rawServerUrl ?? '').trim();
    const config: Record<string, unknown> = { transport: 'http', url, headers };
    if (url === '') {
      return { transport: 'http', config, placeholders, parseError: 'http MCP entry is missing a url/serverUrl' };
    }
    return { transport: 'http', config, placeholders };
  }

  const command = typeof entry.command === 'string' ? entry.command : undefined;
  if (!command) {
    return {
      transport: 'stdio',
      config: {},
      placeholders,
      parseError: 'stdio MCP entry is missing "command" (and has no url/serverUrl)',
    };
  }

  const config: Record<string, unknown> = {
    transport: 'stdio',
    command,
    args: toStringArray(entry.args) ?? [],
    env: toStringRecord(entry.env) ?? {},
  };
  if (typeof entry.cwd === 'string' && entry.cwd.trim() !== '') config.cwd = entry.cwd;
  return { transport: 'stdio', config, placeholders };
}

/** Stable discovery identity for an MCP server. */
export function mcpId(sourceApp: ScannerSourceApp, sourcePath: string, serverId: string): string {
  return `${sourceApp}:${path.resolve(sourcePath)}#${serverId}`;
}

/* -------------------------------------------------------------------------- */
/* Skill / rule discovery                                                     */
/* -------------------------------------------------------------------------- */

export interface SkillScanTarget {
  sourceApp: ScannerSourceApp;
  /** File or directory to inspect. */
  targetPath: string;
  /** Discovery kind recorded on each hit. */
  kind: DiscoveredSkill['kind'];
  /** Only accept files matching this extension when scanning a directory. */
  extension?: '.md' | '.mdc';
  /** Treat the given directory itself as the skill root (directory skill). */
  asSkillDir?: boolean;
}

function buildSkill(
  sourceApp: ScannerSourceApp,
  filePath: string,
  kind: DiscoveredSkill['kind'],
  frontmatter: ParsedFrontmatter,
  text: string,
  skillRootDir?: string,
): DiscoveredSkill {
  const fallbackName = skillRootDir
    ? path.basename(skillRootDir)
    : path.basename(filePath).replace(/\.(md|mdc|markdown)$/i, '');
  return {
    id: `${sourceApp}:${kind}:${path.resolve(filePath)}`,
    sourceApp,
    sourcePath: path.resolve(filePath),
    name: frontmatter.name?.trim() || fallbackName,
    description: frontmatter.description?.trim() || inferDescription(frontmatter.body, text),
    tags: frontmatter.tags,
    kind,
    ...(skillRootDir ? { skillRootDir } : {}),
    alreadyImported: false,
  };
}

function inferDescription(body: string, _fullText: string): string {
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('---') || trimmed.startsWith('```')) {
      continue;
    }
    return trimmed.length > 240 ? `${trimmed.slice(0, 237)}...` : trimmed;
  }
  return '';
}

/** Reads one skill-ish markdown file, tolerating broken frontmatter. */
export function readSkillFile(
  sourceApp: ScannerSourceApp,
  filePath: string,
  kind: DiscoveredSkill['kind'],
  skillRootDir?: string,
): DiscoveredSkill {
  const abs = path.resolve(filePath);
  const base: DiscoveredSkill = {
    id: `${sourceApp}:${kind}:${abs}`,
    sourceApp,
    sourcePath: abs,
    name: skillRootDir ? path.basename(skillRootDir) : path.basename(abs).replace(/\.(md|mdc)$/i, ''),
    description: '',
    tags: [],
    kind,
    ...(skillRootDir ? { skillRootDir } : {}),
    alreadyImported: false,
  };

  const read = readTextFile(abs);
  if (!read.ok || read.text === undefined) {
    return { ...base, parseError: read.error ?? 'unreadable file' };
  }

  try {
    const frontmatter = parseMarkdownFrontmatter(read.text);
    return buildSkill(sourceApp, abs, kind, frontmatter, read.text, skillRootDir);
  } catch (error) {
    return {
      ...base,
      parseError: error instanceof Error ? error.message : String(error),
    };
  }
}

function listFilesRecursive(dirPath: string, depth: number, predicate: (file: string) => boolean): string[] {
  if (depth < 0) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }

  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const child = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(child, depth - 1, predicate));
    } else if (entry.isFile() && predicate(child)) {
      files.push(child);
    }
  }
  return files;
}

/** Resolves `SKILL.md` inside a skill directory (exact match, then case-insensitive). */
function findSkillMarkdown(dirPath: string): string | undefined {
  const exact = path.join(dirPath, 'SKILL.md');
  if (isFile(exact)) return exact;
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.toLowerCase() === 'skill.md') {
        return path.join(dirPath, entry.name);
      }
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

function matchesExtension(filePath: string, extension: string): boolean {
  return filePath.toLowerCase().endsWith(extension.toLowerCase());
}

/**
 * Scans one skill/rule target. Directories are walked read-only; directory
 * skills (`<dir>/SKILL.md`) keep their root so `skill_read_asset` can work.
 */
export function scanSkillTarget(target: SkillScanTarget): DiscoveredSkill[] {
  const abs = path.resolve(target.targetPath);
  const found: DiscoveredSkill[] = [];

  if (isFile(abs)) {
    found.push(readSkillFile(target.sourceApp, abs, target.kind));
    return found;
  }
  if (!isDirectory(abs)) return found;

  if (target.asSkillDir) {
    const skillMd = findSkillMarkdown(abs);
    if (skillMd) {
      found.push(readSkillFile(target.sourceApp, skillMd, target.kind, abs));
      return found;
    }
  }

  const extension = target.extension ?? '.md';
  const files = listFilesRecursive(abs, MAX_INDEX_DEPTH, (file) => matchesExtension(file, extension));
  for (const file of files) {
    if (target.asSkillDir && path.basename(file).toLowerCase() === 'skill.md' && isDirectory(path.dirname(file))) {
      found.push(readSkillFile(target.sourceApp, file, target.kind, path.dirname(file)));
      continue;
    }
    found.push(readSkillFile(target.sourceApp, file, target.kind));
  }
  return found;
}

/**
 * Scans a container directory whose immediate children are skill directories
 * (`skills/<name>/SKILL.md`), skipping unrelated folders silently.
 */
export function scanSkillsContainer(sourceApp: ScannerSourceApp, containerDir: string): DiscoveredSkill[] {
  if (!isDirectory(containerDir)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(containerDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const found: DiscoveredSkill[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const skillDir = path.join(containerDir, entry.name);
    const skillMd = findSkillMarkdown(skillDir);
    if (skillMd) found.push(readSkillFile(sourceApp, skillMd, 'skill', skillDir));
  }
  return found;
}

/** Scans `<dir>/*.<ext>` (non-recursive), used for `rules/*.md` and `rules/*.mdc`. */
export function scanFlatFiles(
  sourceApp: ScannerSourceApp,
  dirPath: string,
  extension: '.md' | '.mdc',
  kind: DiscoveredSkill['kind'],
): DiscoveredSkill[] {
  if (!isDirectory(dirPath)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && matchesExtension(entry.name, extension))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => readSkillFile(sourceApp, path.join(dirPath, entry.name), kind));
}

/** Sources report helper. */
export function sourceReport(
  sourceApp: ScannerSourceApp,
  sourcePath: string,
  status: DiscoverySourceReport['status'],
  mcpCount = 0,
  skillCount = 0,
  error?: string,
): DiscoverySourceReport {
  return {
    path: path.resolve(sourcePath),
    sourceApp,
    status,
    mcpCount,
    skillCount,
    ...(error ? { error } : {}),
  };
}

