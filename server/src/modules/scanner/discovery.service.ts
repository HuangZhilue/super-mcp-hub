/**
 * Phase 4 — discovery & non-destructive import orchestration.
 *
 * `discoverAssets()` fans out to every adapter in parallel, tolerates broken
 * files (surfaced as `parseError` / source reports), de-duplicates hits and
 * marks anything already present in `hub.config.json` as `alreadyImported`.
 *
 * `importDiscoveredItems()` writes the *selection* into `hub.config.json` only:
 * it must never touch the scanned source files (AGENTS.md §2.5).
 */
import fs from 'node:fs';
import path from 'node:path';
import { getConfigStore, type ConfigStore, type HubConfig, type ExternalMcpConfig } from '../../core/config.store.js';
import { rootLogger, type Logger } from '../../core/logger.js';
import { AntigravityAdapter } from './adapters/antigravity.adapter.js';
import { ClaudeCursorAdapter } from './adapters/claude-cursor.adapter.js';
import { CustomAdapter } from './adapters/custom.adapter.js';
import { HermesAdapter } from './adapters/hermes.adapter.js';
import { VscodeCopilotAdapter } from './adapters/vscode-copilot.adapter.js';
import {
  collectPlaceholders,
  isFile,
  isPlainObject,
  pathKey,
  substitutePlaceholdersInTree,
} from './scan.util.js';
import {
  createScannerContext,
  type DiscoveredMcp,
  type DiscoveredSkill,
  type DiscoveryResult,
  type PlaceholderRef,
  type ScannerAdapter,
  type ScannerContext,
} from './scanner.types.js';

export const DEFAULT_SCANNER_ADAPTERS: readonly ScannerAdapter[] = [
  new AntigravityAdapter(),
  new VscodeCopilotAdapter(),
  new HermesAdapter(),
  new ClaudeCursorAdapter(),
  new CustomAdapter(),
];

export interface DiscoveryServiceOptions {
  /** Reads the current hub config (used for `alreadyImported` marking + import). */
  getConfig: () => HubConfig;
  /** Config store used for persistence; defaults to the process-wide store. */
  configStore?: ConfigStore;
  logger?: Logger;
  /** Adapter list override (tests / future sources). */
  adapters?: readonly ScannerAdapter[];
  /** Environment context override; defaults to the real profile paths. */
  context?: Partial<ScannerContext>;
}

export interface DiscoverOptions {
  /** Extra workspace roots for this run (merged with config.workspaceRoots). */
  workspaceRoots?: string[];
}

/* -------------------------------------------------------------------------- */
/* Discovery                                                                  */
/* -------------------------------------------------------------------------- */

export class DiscoveryService {
  private readonly getConfig: () => HubConfig;
  private readonly logger: Logger;
  private readonly adapters: readonly ScannerAdapter[];
  private readonly store: ConfigStore | undefined;
  private readonly contextOverrides: Partial<ScannerContext>;

  constructor(options: DiscoveryServiceOptions) {
    this.getConfig = options.getConfig;
    this.logger = options.logger ?? rootLogger.child('scanner');
    this.adapters = options.adapters ?? DEFAULT_SCANNER_ADAPTERS;
    this.store = options.configStore;
    this.contextOverrides = options.context ?? {};
  }

  /** Builds the scan context from overrides + the current config. */
  buildContext(options: DiscoverOptions = {}): ScannerContext {
    const config = this.getConfig();
    const base = createScannerContext(this.contextOverrides);
    const workspaceRoots = [
      ...(options.workspaceRoots ?? []),
      ...base.workspaceRoots,
      ...config.workspaceRoots,
    ];

    return {
      ...base,
      workspaceRoots: [...new Set(workspaceRoots.map((root) => path.resolve(root)))],
      customScanPaths: {
        mcpConfigFiles: [...config.customScanPaths.mcpConfigFiles],
        skillDirs: [...config.customScanPaths.skillDirs],
      },
    };
  }

  /** Scans every adapter in parallel and returns a de-duplicated, marked result. */
  async discoverAssets(options: DiscoverOptions = {}): Promise<DiscoveryResult> {
    const context = this.buildContext(options);
    const config = this.getConfig();

    const settled = await Promise.all(
      this.adapters.map(async (adapter) => {
        try {
          return await adapter.scan(context);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.logger.warn('scanner adapter failed', { adapter: adapter.sourceApp, error: message });
          return { mcps: [], skills: [], sources: [], adapterError: message };
        }
      }),
    );

    const mcps: DiscoveredMcp[] = [];
    const skills: DiscoveredSkill[] = [];
    const sources: DiscoveryResult['sources'] = [];
    const errors: DiscoveryResult['errors'] = [];

    for (const [index, result] of settled.entries()) {
      const adapter = this.adapters[index];
      if ('adapterError' in result && typeof result.adapterError === 'string') {
        errors.push({ path: adapter?.sourceApp ?? 'unknown', message: result.adapterError });
        continue;
      }
      mcps.push(...result.mcps);
      skills.push(...result.skills);
      sources.push(...result.sources);
      for (const source of result.sources) {
        if (source.error) errors.push({ path: source.path, message: source.error });
      }
    }

    const knownMcpIdentities = new Set(
          Object.values(config.externalMcps).map((entry) => mcpIdentityKey(entry)),
    );
    const knownSkillPaths = new Set(
          Object.values(config.skills).map((entry) => pathKey(path.resolve(entry.path))),
    );

    const dedupedMcps = dedupeById(mcps).map((item) => ({
      ...item,
          alreadyImported: knownMcpIdentities.has(mcpIdentityKey(item.config)),
    }));

    const dedupedSkills = dedupeById(skills).map((item) => ({
      ...item,
      alreadyImported: [
        item.skillRootDir ? pathKey(path.resolve(item.skillRootDir)) : undefined,
        pathKey(path.resolve(item.sourcePath)),
      ].some((candidate) => candidate !== undefined && knownSkillPaths.has(candidate)),
    }));

    this.logger.info('asset discovery finished', {
      mcps: dedupedMcps.length,
      skills: dedupedSkills.length,
      sources: sources.length,
    });

    return { mcps: dedupedMcps, skills: dedupedSkills, sources, errors };
  }

  /* ------------------------------------------------------------------------ */
  /* Import                                                                   */
  /* ------------------------------------------------------------------------ */

  /**
   * Imports the selected discoveries into `hub.config.json`.
   *
   * Registered MCP servers are added with `enabled: true` but are deliberately
   * NOT wired into `profiles[..].enabledMcpServers` — exposure stays a manual
   * switch-matrix decision (Phase 4 requirement).
   */
  async importDiscoveredItems(options: ImportOptions): Promise<ImportResult> {
    const store = this.store ?? getConfigStore();
    const selectionMcps = options.selection?.mcps ?? [];
    const selectionSkills = options.selection?.skills ?? [];

    if (selectionMcps.length === 0 && selectionSkills.length === 0) {
      return {
        importedMcps: [],
        importedSkills: [],
        skipped: [],
        unresolvedPlaceholders: [],
        config: this.getConfig(),
      };
    }

    const resolveEnv = options.resolveEnv ?? ((key: string) => process.env[key]);
    const importedMcps: string[] = [];
    const importedSkills: string[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];
    const unresolvedPlaceholders: PlaceholderRef[] = [];

    const next = await store.update((draft) => {
      for (const item of selectionMcps) {
        const { config: resolvedConfig, unresolved } = substitutePlaceholders(
          item.config,
          options.placeholders ?? {},
          resolveEnv,
        );
        if (item.parseError) {
          skipped.push({ id: item.id, reason: item.parseError });
          continue;
        }
        if (unresolved.length > 0 && options.allowUnresolvedPlaceholders !== true) {
          unresolvedPlaceholders.push(...unresolved);
          skipped.push({
            id: item.id,
            reason: `unresolved placeholders: ${unresolved.map((p) => p.raw).join(', ')}`,
          });
          continue;
        }

        const fingerprint = mcpIdentityKey(resolvedConfig);
        const existingId = Object.entries(draft.externalMcps).find(
                  ([, entry]) => mcpIdentityKey(entry) === fingerprint,
        )?.[0];

        if (existingId && draft.externalMcps[existingId]) {
          if (options.overwrite === true) {
            draft.externalMcps[existingId] = { ...draft.externalMcps[existingId], ...resolvedConfig } as
              HubConfig['externalMcps'][string];
            importedMcps.push(existingId);
          } else {
            skipped.push({ id: item.id, reason: `already imported as "${existingId}"` });
          }
          continue;
        }

        const serverKey = uniqueServerKey(draft, item.serverId);
        draft.externalMcps[serverKey] = resolvedConfig as HubConfig['externalMcps'][string];
        importedMcps.push(serverKey);
      }

      for (const item of selectionSkills) {
        if (item.parseError) {
          skipped.push({ id: item.id, reason: item.parseError });
          continue;
        }
        const targetPath = item.skillRootDir ?? item.sourcePath;
        if (!isFile(targetPath) && !isExistingDirectory(targetPath)) {
          skipped.push({ id: item.id, reason: 'skill path no longer exists' });
          continue;
        }

        const resolvedPath = path.resolve(targetPath);
        const existingId = Object.entries(draft.skills).find(
          ([, entry]) => pathKey(path.resolve(entry.path)) === pathKey(resolvedPath),
        )?.[0];

        if (existingId) {
          skipped.push({ id: item.id, reason: `already imported as skill "${existingId}"` });
          continue;
        }

        const skillId = uniqueSkillId(draft, item.name || path.basename(resolvedPath));
        draft.skills[skillId] = {
          path: resolvedPath,
          enabled: true,
          ...(item.description ? { description: item.description } : {}),
        };
        importedSkills.push(skillId);
      }

      // Surface the new assets without enabling them in the exposure matrix.
      return draft;
    });

    this.logger.info('asset import finished', {
      importedMcps: importedMcps.length,
      importedSkills: importedSkills.length,
      skipped: skipped.length,
    });

    return { importedMcps, importedSkills, skipped, unresolvedPlaceholders, config: next };
  }
}

/* -------------------------------------------------------------------------- */
/* Import types & helpers                                                     */
/* -------------------------------------------------------------------------- */

export interface ImportOptions {
  selection: { mcps?: DiscoveredMcp[]; skills?: DiscoveredSkill[] };
  /** Explicit values for `${input:<key>}` placeholders. */
  placeholders?: Record<string, string>;
  /** Env lookup override (`${env:<key>}`); defaults to `process.env`. */
  resolveEnv?: (key: string) => string | undefined;
  /** Import even when placeholders could not be resolved (default false). */
  allowUnresolvedPlaceholders?: boolean;
  /** Replace an existing entry with identical shape (default false). */
  overwrite?: boolean;
}

export interface ImportResult {
  importedMcps: string[];
  importedSkills: string[];
  skipped: Array<{ id: string; reason: string }>;
  unresolvedPlaceholders: PlaceholderRef[];
  config: HubConfig;
}

function isExistingDirectory(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function dedupeById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Map<string, T>();
  for (const item of items) {
    if (!seen.has(item.id)) seen.set(item.id, item);
  }
  return [...seen.values()];
}

/**
 * Identity key for a normalized MCP server.
 *
 * Values that may legitimately differ before/after an import are excluded:
 * env/header *values* (they can hold `${input:...}` placeholders) and `cwd`.
 * Keys, command, args and url stay part of the identity so two distinct
 * servers with the same binary are never conflated.
 */
export function mcpIdentityKey(config: ExternalMcpConfig | Record<string, unknown>): string {
  const record = (config ?? {}) as Record<string, unknown>;
  const transport =
    record.transport === 'http' || record.url !== undefined || record.serverUrl !== undefined
      ? 'http'
      : 'stdio';

  if (transport === 'http') {
    return JSON.stringify({
      transport,
      url: String(record.url ?? record.serverUrl ?? '').trim(),
      headerKeys: Object.keys(sortRecord(record.headers)).map((key) => key.toLowerCase()).sort(),
    });
  }

  return JSON.stringify({
    transport,
    command: String(record.command ?? '').trim(),
    args: Array.isArray(record.args) ? record.args.map(String) : [],
    envKeys: Object.keys(sortRecord(record.env)).sort(),
  });
}

function sortRecord(value: unknown): Record<string, string> {
  if (!isPlainObject(value)) return {};
  const entries = Object.entries(value)
    .map(([key, item]) => [key, item === null || item === undefined ? '' : String(item)] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  return Object.fromEntries(entries);
}

/** `serverId` if free, otherwise `serverId-2`, `serverId-3`, ... */
function uniqueServerKey(config: HubConfig, serverId: string): string {
  const base = serverId.trim() === '' ? 'discovered-mcp' : serverId.trim();
  if (!(base in config.externalMcps)) return base;
  let counter = 2;
  while (`${base}-${counter}` in config.externalMcps) counter += 1;
  return `${base}-${counter}`;
}

function slugify(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug === '' ? 'discovered-skill' : slug;
}

function uniqueSkillId(config: HubConfig, name: string): string {
  const base = slugify(name);
  if (!(base in config.skills)) return base;
  let counter = 2;
  while (`${base}-${counter}` in config.skills) counter += 1;
  return `${base}-${counter}`;
}

/**
 * Replaces `${env:KEY}` (from the environment / `.env`) and `${input:KEY}`
 * (from the import form) inside every string of a config tree, returning the
 * still-unresolved placeholders.
 */
export function substitutePlaceholders(
  value: unknown,
  inputs: Record<string, string>,
  resolveEnv: (key: string) => string | undefined,
): { config: Record<string, unknown>; unresolved: PlaceholderRef[] } {
  const substituted = substitutePlaceholdersInTree(value ?? {}, inputs, resolveEnv);
  const config = isPlainObject(substituted) ? substituted : {};
  return { config, unresolved: collectPlaceholders(config) };
}