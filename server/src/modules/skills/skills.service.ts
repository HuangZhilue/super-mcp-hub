import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { resolveProfile, type HubConfig, type SkillEntry } from '../../core/config.store.js';
import { rootLogger, type Logger } from '../../core/logger.js';
import {
  errorResult,
  formatZodError,
  textResult,
  type DevToolsRuntime,
  type RegisteredTool,
  type ToolAnnotations,
} from '../dev-tools/tool.util.js';
import {
  isPathWithin,
  normalizeForCompare,
  resolveRealPath,
} from '../dev-tools/workspace.guard.js';

export const DEFAULT_SKILL_INDEX_MAX_CHARS = 3500;
export const MAX_SKILL_ASSET_BYTES = 2 * 1024 * 1024;
const INDEXED_ASSET_DIRS = ['references', 'templates'] as const;

const READ_ONLY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export interface SkillMetadata {
  id: string;
  name: string;
  description: string;
  tags: string[];
  kind: 'directory' | 'file';
  mainFilePath: string;
  skillRootDir?: string;
  assets: string[];
}

export interface LoadedSkill extends SkillMetadata {
  content: string;
  body: string;
}

export class SkillAccessError extends Error {
  readonly code:
    | 'NOT_FOUND'
    | 'DISABLED'
    | 'INVALID_ASSET_PATH'
    | 'OUTSIDE_SKILL_DIR'
    | 'NOT_A_DIRECTORY_SKILL';

  constructor(
    code:
      | 'NOT_FOUND'
      | 'DISABLED'
      | 'INVALID_ASSET_PATH'
      | 'OUTSIDE_SKILL_DIR'
      | 'NOT_A_DIRECTORY_SKILL',
    message: string,
  ) {
    super(message);
    this.name = 'SkillAccessError';
    this.code = code;
  }
}

export interface SkillsServiceOptions {
  getConfig: () => HubConfig;
  logger?: Logger;
}

export interface ParsedFrontmatter {
  name?: string;
  description?: string;
  tags: string[];
  body: string;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function normalizeTags(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => (typeof item === 'string' || typeof item === 'number' ? String(item).trim() : ''))
      .filter((item) => item.length > 0);
  }
  if (typeof raw === 'string') {
    return raw
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  }
  return [];
}

function inferDescriptionFromBody(body: string): string {
  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#') || trimmed.startsWith('```') || trimmed.startsWith('---')) continue;
    return trimmed;
  }
  return '';
}

export function parseMarkdownFrontmatter(rawText: string): ParsedFrontmatter {
  const text = stripBom(rawText);
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/);
  if (!match) {
    return { tags: [], body: text };
  }

  const yamlSource = match[1] ?? '';
  const body = match[2] ?? '';

  try {
    const parsed = YAML.parse(yamlSource);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { tags: [], body };
    }
    const obj = parsed as Record<string, unknown>;
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : undefined;
    const description =
      typeof obj.description === 'string' && obj.description.trim()
        ? obj.description.trim()
        : undefined;
    const tags = normalizeTags(obj.tags);
    return { name, description, tags, body };
  } catch {
    return { tags: [], body };
  }
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function toPosixRelative(rootDir: string, targetPath: string): string {
  return path.relative(rootDir, targetPath).split(path.sep).join('/');
}

function findSkillMarkdownInDir(dirPath: string): string | undefined {
  const exact = path.join(dirPath, 'SKILL.md');
  try {
    if (fs.statSync(exact).isFile()) return exact;
  } catch {
    /* ignore */
  }
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.toLowerCase() !== 'skill.md') continue;
      const candidate = path.join(dirPath, entry.name);
      if (entry.isFile()) return candidate;
      if (entry.isSymbolicLink()) {
        try {
          if (fs.statSync(candidate).isFile()) return candidate;
        } catch {
          /* ignore broken symlink */
        }
      }
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

function indexSkillAssets(realRootDir: string): string[] {
  const assets: string[] = [];
  const visitedDirs = new Set<string>([normalizeForCompare(realRootDir)]);

  const walk = (currentDir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const candidate = path.join(currentDir, entry.name);
      let realCandidate: string;
      let stat: fs.Stats;
      try {
        realCandidate = resolveRealPath(candidate).realPath;
        if (!isPathWithin(realCandidate, realRootDir)) continue;
        stat = fs.statSync(realCandidate);
      } catch {
        continue;
      }

      if (stat.isDirectory()) {
        const key = normalizeForCompare(realCandidate);
        if (visitedDirs.has(key)) continue;
        visitedDirs.add(key);
        walk(realCandidate);
      } else if (stat.isFile()) {
        assets.push(toPosixRelative(realRootDir, realCandidate));
      }
    }
  };

  for (const subDirName of INDEXED_ASSET_DIRS) {
    const subDir = path.join(realRootDir, subDirName);
    let realSubDir: string;
    try {
      realSubDir = resolveRealPath(subDir).realPath;
      if (!isPathWithin(realSubDir, realRootDir)) continue;
      if (!fs.statSync(realSubDir).isDirectory()) continue;
    } catch {
      continue;
    }
    const key = normalizeForCompare(realSubDir);
    if (!visitedDirs.has(key)) {
      visitedDirs.add(key);
      walk(realSubDir);
    }
  }

  assets.sort((a, b) => a.localeCompare(b));
  return assets;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function truncateLine(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 3) return text.slice(0, maxLen);
  return `${text.slice(0, maxLen - 3)}...`;
}

function isAbsoluteOrDrivePath(rawPath: string): boolean {
  if (path.isAbsolute(rawPath)) return true;
  if (/^[a-zA-Z]:/.test(rawPath)) return true;
  if (rawPath.startsWith('\\\\') || rawPath.startsWith('/')) return true;
  return false;
}

/**
 * Manages registered Skills (both directory-based `SKILL.md` with
 * `references/` + `templates/` and standalone `.md`/`.mdc` files).
 *
 * Security scope is intentionally independent from `workspaceRoots` and the
 * `~/.gemini` workspace blacklist: read-only access is strictly confined via
 * `realpath` checks inside each explicitly registered & enabled skill entry.
 */
export class SkillsService {
  private readonly getConfig: () => HubConfig;
  private readonly logger: Logger;

  constructor(options: SkillsServiceOptions) {
    this.getConfig = options.getConfig;
    this.logger = options.logger ?? rootLogger.child('skills');
  }

  private isSkillAllowedInProfile(
    skillId: string,
    entry: SkillEntry,
    profileName?: string,
  ): boolean {
    if (entry.enabled === false) return false;
    const config = this.getConfig();
    const profile = resolveProfile(config, profileName);
    return profile.enabledSkills.includes('*') || profile.enabledSkills.includes(skillId);
  }

  private resolveSkillEntry(skillId: string, entry: SkillEntry): LoadedSkill {
    const resolvedInput = path.resolve(entry.path);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolvedInput);
    } catch {
      throw new SkillAccessError('NOT_FOUND', `Skill path does not exist for "${skillId}"`);
    }

    let kind: 'directory' | 'file';
    let skillRootDir: string | undefined;
    let mainFilePath: string;

    if (stat.isDirectory()) {
      const skillMd = findSkillMarkdownInDir(resolvedInput);
      if (!skillMd) {
        throw new SkillAccessError('NOT_FOUND', `No SKILL.md found in directory for "${skillId}"`);
      }
      kind = 'directory';
      skillRootDir = fs.realpathSync(resolvedInput);
      mainFilePath = fs.realpathSync(skillMd);
      if (!isPathWithin(mainFilePath, skillRootDir)) {
        throw new SkillAccessError(
          'OUTSIDE_SKILL_DIR',
          `SKILL.md for "${skillId}" escapes its skill directory`,
        );
      }
    } else if (stat.isFile()) {
      const realFile = fs.realpathSync(resolvedInput);
      const baseLower = path.basename(realFile).toLowerCase();
      if (baseLower === 'skill.md') {
        kind = 'directory';
        skillRootDir = fs.realpathSync(path.dirname(realFile));
        mainFilePath = realFile;
      } else {
        kind = 'file';
        mainFilePath = realFile;
      }
    } else {
      throw new SkillAccessError('NOT_FOUND', `Skill path for "${skillId}" is neither file nor directory`);
    }

    const content = stripBom(fs.readFileSync(mainFilePath, 'utf8'));
    const parsed = parseMarkdownFrontmatter(content);
    const name = parsed.name ?? entry.id ?? skillId;
    const description =
      parsed.description ??
      (entry.description?.trim() ? entry.description.trim() : undefined) ??
      inferDescriptionFromBody(parsed.body);
    const assets = kind === 'directory' && skillRootDir ? indexSkillAssets(skillRootDir) : [];

    return {
      id: skillId,
      name,
      description,
      tags: parsed.tags,
      kind,
      mainFilePath,
      ...(skillRootDir ? { skillRootDir } : {}),
      assets,
      content,
      body: parsed.body,
    };
  }

  /**
   * Every registered skill (independent of the profile), so the exposure matrix
   * can render a switch for each one. Unreadable entries are reported with the
   * parse error instead of being silently dropped.
   */
  listRegisteredSkills(): Array<
    SkillMetadata & { registered: true; enabled: boolean; error?: string }
  > {
    const config = this.getConfig();
    const out: Array<SkillMetadata & { registered: true; enabled: boolean; error?: string }> = [];

    for (const [skillId, entry] of Object.entries(config.skills)) {
      const enabled = entry.enabled !== false;
      try {
        const loaded = this.resolveSkillEntry(skillId, entry);
        out.push({
          id: loaded.id,
          name: loaded.name,
          description: loaded.description,
          tags: loaded.tags,
          kind: loaded.kind,
          mainFilePath: loaded.mainFilePath,
          ...(loaded.skillRootDir ? { skillRootDir: loaded.skillRootDir } : {}),
          assets: loaded.assets,
          registered: true,
          enabled,
        });
      } catch (error) {
        out.push({
          id: skillId,
          name: skillId,
          description: entry.description ?? '',
          tags: [],
          kind: 'file',
          mainFilePath: path.resolve(entry.path),
          assets: [],
          registered: true,
          enabled,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return out;
  }

  /** Lists metadata for all registered Skills enabled in the active/given profile. */
  listSkills(profileName?: string): SkillMetadata[] {
    const config = this.getConfig();
    const out: SkillMetadata[] = [];

    for (const [skillId, entry] of Object.entries(config.skills)) {
      if (!this.isSkillAllowedInProfile(skillId, entry, profileName)) continue;
      try {
        const loaded = this.resolveSkillEntry(skillId, entry);
        out.push({
          id: loaded.id,
          name: loaded.name,
          description: loaded.description,
          tags: loaded.tags,
          kind: loaded.kind,
          mainFilePath: loaded.mainFilePath,
          ...(loaded.skillRootDir ? { skillRootDir: loaded.skillRootDir } : {}),
          assets: loaded.assets,
        });
      } catch (error) {
        this.logger.warn('skipping unreadable registered skill', {
          skillId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return out;
  }

  /** Reads full markdown content & metadata for a registered & enabled Skill. */
  readSkill(skillId: string, profileName?: string): LoadedSkill {
    const config = this.getConfig();
    const entry = config.skills[skillId];
    if (!entry) {
      throw new SkillAccessError('NOT_FOUND', `Unknown skill: "${skillId}"`);
    }
    if (!this.isSkillAllowedInProfile(skillId, entry, profileName)) {
      throw new SkillAccessError(
        'DISABLED',
        `Skill "${skillId}" is disabled or not enabled in the active profile`,
      );
    }

    return this.resolveSkillEntry(skillId, entry);
  }

  /**
   * Reads a relative asset file inside a directory-based Skill (such as
   * `references/...` or `templates/...`), strictly confined by `realpath`
   * inside that skill's root directory.
   */
  readSkillAsset(skillId: string, assetPath: string, profileName?: string): {
    skill: SkillMetadata;
    assetPath: string;
    content: string;
  } {
    if (typeof assetPath !== 'string' || assetPath.trim() === '' || assetPath.includes('\0')) {
      throw new SkillAccessError('INVALID_ASSET_PATH', 'assetPath must be a valid relative path');
    }

    const trimmed = assetPath.trim();
    if (isAbsoluteOrDrivePath(trimmed)) {
      throw new SkillAccessError(
        'OUTSIDE_SKILL_DIR',
        `Access denied: absolute path "${assetPath}" is not permitted`,
      );
    }

    const skill = this.readSkill(skillId, profileName);
    if (skill.kind !== 'directory' || !skill.skillRootDir) {
      throw new SkillAccessError(
        'NOT_A_DIRECTORY_SKILL',
        `Skill "${skillId}" is a single-file skill and has no asset directory`,
      );
    }

    const rootDir = skill.skillRootDir;
    const candidate = path.resolve(rootDir, trimmed);

    let realCandidate: string;
    let exists: boolean;
    try {
      const resolved = resolveRealPath(candidate);
      realCandidate = resolved.realPath;
      exists = resolved.exists;
    } catch (error) {
      throw new SkillAccessError(
        'INVALID_ASSET_PATH',
        `Invalid asset path "${assetPath}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (
      !isPathWithin(realCandidate, rootDir) ||
      normalizeForCompare(realCandidate) === normalizeForCompare(rootDir)
    ) {
      throw new SkillAccessError(
        'OUTSIDE_SKILL_DIR',
        `Access denied: "${assetPath}" resolves outside skill "${skillId}" directory`,
      );
    }

    if (!exists) {
      throw new SkillAccessError(
        'NOT_FOUND',
        `Asset "${assetPath}" does not exist in skill "${skillId}"`,
      );
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(realCandidate);
    } catch {
      throw new SkillAccessError(
        'NOT_FOUND',
        `Asset "${assetPath}" cannot be accessed in skill "${skillId}"`,
      );
    }

    if (!stat.isFile()) {
      throw new SkillAccessError(
        'INVALID_ASSET_PATH',
        `Asset "${assetPath}" is not a regular file`,
      );
    }
    if (stat.size > MAX_SKILL_ASSET_BYTES) {
      throw new SkillAccessError(
        'INVALID_ASSET_PATH',
        `Asset "${assetPath}" exceeds ${MAX_SKILL_ASSET_BYTES} bytes limit`,
      );
    }

    const buf = fs.readFileSync(realCandidate);
    if (isBinaryBuffer(buf)) {
      throw new SkillAccessError(
        'INVALID_ASSET_PATH',
        `Asset "${assetPath}" appears to be binary and cannot be read as UTF-8 text`,
      );
    }

    return {
      skill,
      assetPath: toPosixRelative(rootDir, realCandidate),
      content: stripBom(buf.toString('utf8')),
    };
  }

  /**
   * Builds a compact single-line index prompt of enabled skills for inclusion
   * inside `initialize.instructions`, strictly capped at `maxChars`.
   */
  buildSkillIndexPrompt(
    enabledSkillIds: readonly string[],
    maxChars: number = DEFAULT_SKILL_INDEX_MAX_CHARS,
  ): string {
    if (maxChars <= 0 || enabledSkillIds.length === 0) return '';

    const config = this.getConfig();
    const allowAll = enabledSkillIds.includes('*');
    const selectedIds = allowAll
      ? Object.keys(config.skills)
      : enabledSkillIds.filter((id, idx, arr) => arr.indexOf(id) === idx);

    const lines: string[] = [];
    for (const skillId of selectedIds) {
      const entry = config.skills[skillId];
      if (!entry || entry.enabled === false) continue;

      try {
        const resolved = this.resolveSkillEntry(skillId, entry);
        const desc = collapseWhitespace(resolved.description) || resolved.name;
        lines.push(`- ${skillId}: ${truncateLine(desc, 200)}`);
      } catch {
        const fallback = collapseWhitespace(entry.description ?? '');
        if (fallback) {
          lines.push(`- ${skillId}: ${truncateLine(fallback, 200)}`);
        }
      }
    }

    if (lines.length === 0) return '';

    const header = '## Enabled Skills (call `skill_read` or `skill_read_asset` on demand)';
    if (header.length >= maxChars) {
      return header.slice(0, maxChars);
    }

    const suffix = '\n- ... (more skills available via skill_list)';
    const outputLines: string[] = [header];
    let currentLen = header.length;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const addition = `\n${line}`;
      const hasMoreAfter = i < lines.length - 1;
      const reserve = hasMoreAfter ? suffix.length : 0;

      if (currentLen + addition.length + reserve <= maxChars) {
        outputLines.push(line);
        currentLen += addition.length;
      } else {
        if (currentLen + suffix.length <= maxChars) {
          return `${outputLines.join('\n')}${suffix}`;
        }
        break;
      }
    }

    return outputLines.join('\n').slice(0, maxChars);
  }
}

/* -------------------------------------------------------------------------- */
/* MCP Skill Tools                                                            */
/* -------------------------------------------------------------------------- */

const skillListArgsSchema = z.object({
  tag: z.string().optional(),
  query: z.string().optional(),
});

const skillReadArgsSchema = z.object({
  skillId: z.string().min(1),
});

const skillReadAssetArgsSchema = z.object({
  skillId: z.string().min(1),
  assetPath: z.string().min(1),
});

export function createSkillTools(
  skillsService: SkillsService,
  _runtime: DevToolsRuntime,
): RegisteredTool[] {
  const skillListTool: RegisteredTool = {
    name: 'skill_list',
    description:
      'List all Skills enabled for the active profile, including their tags, description, and indexed references/templates assets.',
    inputSchema: {
      type: 'object',
      properties: {
        tag: { type: 'string', description: 'Optional tag filter (case-insensitive).' },
        query: { type: 'string', description: 'Optional substring filter on id/name/description.' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
    handler: (args, context) => {
      const parsed = skillListArgsSchema.safeParse(args ?? {});
      if (!parsed.success) return errorResult(formatZodError(parsed.error));

      let skills = skillsService.listSkills(context.profileName);
      if (parsed.data.tag) {
        const needle = parsed.data.tag.trim().toLowerCase();
        skills = skills.filter((s) => s.tags.some((t) => t.toLowerCase() === needle));
      }
      if (parsed.data.query) {
        const needle = parsed.data.query.trim().toLowerCase();
        skills = skills.filter(
          (s) =>
            s.id.toLowerCase().includes(needle) ||
            s.name.toLowerCase().includes(needle) ||
            s.description.toLowerCase().includes(needle),
        );
      }

      if (skills.length === 0) {
        return textResult('No enabled skills matched.');
      }

      const lines = skills.map((s) => {
        const tagsText = s.tags.length > 0 ? ` [tags: ${s.tags.join(', ')}]` : '';
        const assetsText = s.assets.length > 0 ? ` | assets: ${s.assets.join(', ')}` : '';
        return `- ${s.id} (${s.name}, ${s.kind})${tagsText}: ${s.description || '(no description)'}${assetsText}`;
      });
      return textResult(lines.join('\n'));
    },
  };

  const skillReadTool: RegisteredTool = {
    name: 'skill_read',
    description:
      'Read the full SKILL.md (or single-file skill) instructions and list its available reference/template assets.',
    inputSchema: {
      type: 'object',
      properties: {
        skillId: { type: 'string', description: 'Skill ID from skill_list or instructions index.' },
      },
      required: ['skillId'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
    handler: (args, context) => {
      const parsed = skillReadArgsSchema.safeParse(args ?? {});
      if (!parsed.success) return errorResult(formatZodError(parsed.error));

      try {
        const skill = skillsService.readSkill(parsed.data.skillId, context.profileName);
        const header = [
          `id: ${skill.id}`,
          `name: ${skill.name}`,
          `kind: ${skill.kind}`,
          `tags: ${skill.tags.join(', ') || '(none)'}`,
          `assets: ${skill.assets.join(', ') || '(none)'}`,
          '--- content ---',
          skill.content,
        ].join('\n');
        return textResult(header);
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  };

  const skillReadAssetTool: RegisteredTool = {
    name: 'skill_read_asset',
    description:
      'Read a relative asset file (e.g. references/api.md or templates/starter.ts) inside an enabled directory-based Skill.',
    inputSchema: {
      type: 'object',
      properties: {
        skillId: { type: 'string', description: 'Directory-based skill ID.' },
        assetPath: { type: 'string', description: 'Relative path inside the skill directory.' },
      },
      required: ['skillId', 'assetPath'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
    handler: (args, context) => {
      const parsed = skillReadAssetArgsSchema.safeParse(args ?? {});
      if (!parsed.success) return errorResult(formatZodError(parsed.error));

      try {
        const res = skillsService.readSkillAsset(
          parsed.data.skillId,
          parsed.data.assetPath,
          context.profileName,
        );
        return textResult(
          [`skillId: ${res.skill.id}`, `assetPath: ${res.assetPath}`, '--- content ---', res.content].join(
            '\n',
          ),
        );
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  };

  return [skillListTool, skillReadTool, skillReadAssetTool];
}
