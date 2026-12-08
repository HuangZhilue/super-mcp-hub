/**
 * Shared adapter plumbing: every source app stores MCP servers as
 * `{ <containerKey>: { <serverId>: <entry> } }`, so one tolerant reader serves
 * all of them as long as the container key is declared explicitly.
 */
import path from 'node:path';
import {
  isPlainObject,
  mcpId,
  normalizeMcpEntry,
  readJsonFile,
  readYamlFile,
  sourceReport,
} from '../scan.util.js';
import type {
  DiscoveredMcp,
  DiscoveredSkill,
  DiscoverySourceReport,
  ScannerSourceApp,
} from '../scanner.types.js';

export type McpFileFormat = 'json' | 'yaml';

export interface McpConfigFileSpec {
  sourceApp: ScannerSourceApp;
  filePath: string;
  /** Top-level keys holding the server map, first present wins. */
  containerKeys: readonly string[];
  format?: McpFileFormat;
}

export interface McpConfigFileScan {
  mcps: DiscoveredMcp[];
  report: DiscoverySourceReport;
}

/**
 * Reads one MCP config file read-only and normalizes every server entry.
 * Corrupt files and individual broken entries are reported, never thrown.
 */
export function scanMcpConfigFile(spec: McpConfigFileSpec): McpConfigFileScan {
  const abs = path.resolve(spec.filePath);
  const parsed = spec.format === 'yaml' ? readYamlFile(abs) : readJsonFile(abs);

  if (!parsed.ok) {
    return { mcps: [], report: sourceReport(spec.sourceApp, abs, parsed.status, 0, 0, parsed.error) };
  }
  if (!isPlainObject(parsed.data)) {
    return {
      mcps: [],
      report: sourceReport(
        spec.sourceApp,
        abs,
        'invalid',
        0,
        0,
        'top-level value is not an object',
      ),
    };
  }

  const root = parsed.data;
  const containerKey = spec.containerKeys.find((key) => isPlainObject(root[key]));
  if (!containerKey) {
    return { mcps: [], report: sourceReport(spec.sourceApp, abs, 'parsed', 0, 0) };
  }

  const servers = root[containerKey] as Record<string, unknown>;
  const mcps: DiscoveredMcp[] = [];

  for (const [serverId, entry] of Object.entries(servers)) {
    const normalized = normalizeMcpEntry({
      sourceApp: spec.sourceApp,
      sourcePath: abs,
      serverId,
      entry,
      placeholderBasePath: `${containerKey}.${serverId}`,
    });

    mcps.push({
      id: mcpId(spec.sourceApp, abs, serverId),
      serverId,
      sourceApp: spec.sourceApp,
      sourcePath: abs,
      transport: normalized.transport,
      config: normalized.config,
      hasPlaceholders: normalized.placeholders.length > 0,
      placeholders: normalized.placeholders,
      alreadyImported: false,
      ...(normalized.parseError ? { parseError: normalized.parseError } : {}),
    });
  }

  return { mcps, report: sourceReport(spec.sourceApp, abs, 'parsed', mcps.length, 0) };
}

/** Scans many config files, concatenating results (missing files stay silent). */
export function scanMcpConfigFiles(specs: McpConfigFileSpec[]): {
  mcps: DiscoveredMcp[];
  reports: DiscoverySourceReport[];
} {
  const mcps: DiscoveredMcp[] = [];
  const reports: DiscoverySourceReport[] = [];

  for (const spec of specs) {
    const result = scanMcpConfigFile(spec);
    mcps.push(...result.mcps);
    reports.push(result.report);
  }

  return { mcps, reports };
}

/** Joins a workspace root with a relative path when the root exists. */
export function inWorkspace(root: string, ...segments: string[]): string {
  return path.join(root, ...segments);
}

/** Drops duplicate MCP hits discovered through overlapping scan paths. */
export function dedupeMcps(mcps: DiscoveredMcp[]): DiscoveredMcp[] {
  const seen = new Map<string, DiscoveredMcp>();
  for (const item of mcps) {
    const key = `${item.sourceApp}|${item.serverId}|${JSON.stringify(item.config)}`;
    if (!seen.has(key)) seen.set(key, item);
  }
  return [...seen.values()];
}

/** Drops duplicate skill/rule hits (identity is the source file path). */
export function dedupeSkills(skills: DiscoveredSkill[]): DiscoveredSkill[] {
  const seen = new Map<string, DiscoveredSkill>();
  for (const item of skills) {
    if (!seen.has(item.id)) seen.set(item.id, item);
  }
  return [...seen.values()];
}