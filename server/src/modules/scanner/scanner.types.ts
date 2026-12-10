/**
 * Phase 4 — local AI asset discovery types.
 *
 * Every adapter is strictly **read-only**: it never writes to, renames, or
 * touches the files it inspects. Discovery therefore works on plain paths that
 * are resolved from an injectable `ScannerContext`, which makes the whole
 * module unit-testable without touching the real user profile.
 */
import path from 'node:path';

/** Supported (and custom) source applications. */
export type ScannerSourceApp =
  | 'shared-agents'
  | 'antigravity'
  | 'vscode'
  | 'copilot'
  | 'hermes'
  | 'claude'
  | 'cursor'
  | 'custom';

export type ScannerTransport = 'stdio' | 'http';

/** What kind of AI asset a discovery hit represents. */
export type DiscoveredAssetKind = 'mcp' | 'skill' | 'rule' | 'instructions';

/** A `${input:...}` / `${env:...}` style placeholder located inside a string. */
export interface PlaceholderRef {
  /** Raw placeholder as written in the source file, e.g. `${input:token}`. */
  raw: string;
  /** Placeholder flavor (`input`, `env`, ...). */
  type: string;
  /** Placeholder payload, e.g. `token`. */
  key: string;
  /** Dot-path of the location inside the normalized MCP config, e.g. `headers.Authorization`. */
  path: string;
}

/** Issue raised while parsing a single source file (never fatal). */
export interface ParseIssue {
  path: string;
  message: string;
}

/** Normalized MCP server definition discovered in another tool's config. */
export interface DiscoveredMcp {
  /** Stable identity: `${sourceApp}:${sourcePath}#${serverId}`. */
  id: string;
  /** Server name as written by the source application. */
  serverId: string;
  sourceApp: ScannerSourceApp;
  /** Absolute path of the file the definition came from. */
  sourcePath: string;
  transport: ScannerTransport;
  /**
   * Normalized server config, directly usable as `externalMcps[...]`:
   * stdio -> `{ transport, command, args, env, cwd? }`,
   * http  -> `{ transport, url, headers }`.
   */
  config: Record<string, unknown>;
  /** True when at least one `${input:...}` / `${env:...}` placeholder remains. */
  hasPlaceholders: boolean;
  placeholders: PlaceholderRef[];
  /** True when an MCP with the same normalized shape is already in hub.config.json. */
  alreadyImported: boolean;
  /** Other tools that also reference this same underlying config file via symlink/hardlink. */
  sharedWith?: string[];
  /** Present when this specific server entry could not be normalized. */
  parseError?: string;
}

/** Normalized Skill / Rule / instruction document discovered on disk. */
export interface DiscoveredSkill {
  /** Stable identity: `${sourceApp}:${kind}:${path}`. */
  id: string;
  sourceApp: ScannerSourceApp;
  /** Absolute path of `SKILL.md`, the rule `.md`/`.mdc`, or `AGENTS.md`. */
  sourcePath: string;
  /** Human readable name (frontmatter `name`, otherwise directory/file stem). */
  name: string;
  description: string;
  tags: string[];
  kind: DiscoveredAssetKind;
  /** Directory-based skills expose their root; single files leave it undefined. */
  skillRootDir?: string;
  /** True when an equivalent `hub.config.json` skill entry already exists. */
  alreadyImported: boolean;
  /** Other tools that link to this same underlying skill directory/file (e.g. via mklink). */
  sharedWith?: string[];
  parseError?: string;
}

/** A config/skill file that could not be read or parsed at all. */
export interface DiscoverySourceReport {
  path: string;
  sourceApp: ScannerSourceApp;
  status: 'parsed' | 'missing' | 'unreadable' | 'invalid';
  mcpCount: number;
  skillCount: number;
  error?: string;
}

export interface DiscoveryResult {
  mcps: DiscoveredMcp[];
  skills: DiscoveredSkill[];
  sources: DiscoverySourceReport[];
  errors: ParseIssue[];
}

/**
 * Injected filesystem/environment context.
 *
 * Tests point these at a temporary fixture tree; production uses the real
 * profile paths, so no adapter ever hardcodes `os.homedir()`.
 */
export interface ScannerContext {
  /** Simulated `%USERPROFILE%` / `$HOME`. */
  homeDir: string;
  /** Simulated `%APPDATA%` (Roaming). */
  appDataDir: string;
  /** Simulated `%LOCALAPPDATA%`. */
  localAppDataDir: string;
  /** Directories to inspect for workspace-scoped assets (`.agents/`, `.vscode/`, ...). */
  workspaceRoots: string[];
  /** User-configured extra scan targets. */
  customScanPaths: { scanDirs: string[]; mcpConfigFiles: string[]; skillDirs: string[] };
}

/** One scanner adapter (one per source application). */
export interface ScannerAdapter {
  readonly sourceApp: ScannerSourceApp;
  scan(context: ScannerContext): Promise<AdapterScanResult>;
}

export interface AdapterScanResult {
  mcps: DiscoveredMcp[];
  skills: DiscoveredSkill[];
  sources: DiscoverySourceReport[];
}

/** Builds a fully defaulted `ScannerContext` from the process environment. */
export function createScannerContext(overrides: Partial<ScannerContext> = {}): ScannerContext {
  const homeDir =
    overrides.homeDir ?? process.env.USERPROFILE ?? process.env.HOME ?? process.cwd();
  return {
    homeDir,
    appDataDir:
      overrides.appDataDir ?? process.env.APPDATA ?? path.join(homeDir, 'AppData', 'Roaming'),
    localAppDataDir:
      overrides.localAppDataDir ?? process.env.LOCALAPPDATA ?? path.join(homeDir, 'AppData', 'Local'),
    workspaceRoots: overrides.workspaceRoots ?? [],
    customScanPaths: overrides.customScanPaths ?? { scanDirs: [], mcpConfigFiles: [], skillDirs: [] },
  };
}