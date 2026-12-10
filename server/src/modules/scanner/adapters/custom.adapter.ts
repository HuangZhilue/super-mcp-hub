/**
 * Custom adapter (SPEC §3.6): scans user-supplied `customScanPaths`.
 *
 * `mcpConfigFiles` entries are JSON files (a YAML file also works when it ends
 * in `.yaml`/`.yml`); the adapter auto-detects the server container key, so no
 * top-level key has to be declared by the user. `skillDirs` entries accept
 * either a skill container directory or a direct `SKILL.md`/rule file.
 */
import path from 'node:path';
import { dedupeMcps, scanMcpConfigFiles, type McpConfigFileSpec } from './adapter.util.js';
import {
  findFilesByNameRecursive,
  isDirectory,
  isFile,
  scanSkillTarget,
  scanSkillsContainer,
  sourceReport,
} from '../scan.util.js';
import type {
  AdapterScanResult,
  DiscoveredSkill,
  DiscoverySourceReport,
  ScannerAdapter,
  ScannerContext,
} from '../scanner.types.js';
import { dedupeSkills } from './adapter.util.js';

const AUTO_CONTAINER_KEYS = [
  'mcpServers',
  'servers',
  'mcp_servers',
  'mcp_config',
  'mcpConfig',
  'mcp',
] as const;

const MCP_CONFIG_FILE_NAMES = [
  'mcp_config.json',
  'mcp.json',
  '.mcp.json',
  'mcp-config.json',
  'config.yaml',
  'config.yml',
] as const;
const CUSTOM_SCAN_DEPTH = 6;

export class CustomAdapter implements ScannerAdapter {
  readonly sourceApp = 'custom' as const;

  async scan(context: ScannerContext): Promise<AdapterScanResult> {
    const explicitSpecs: McpConfigFileSpec[] = context.customScanPaths.mcpConfigFiles
      .filter((filePath) => typeof filePath === 'string' && filePath.trim() !== '')
      .map((filePath) => ({
        sourceApp: this.sourceApp,
        filePath: path.resolve(filePath),
        containerKeys: AUTO_CONTAINER_KEYS,
        format: /\.ya?ml$/i.test(filePath) ? ('yaml' as const) : ('json' as const),
      }));

    const directorySpecs = context.customScanPaths.scanDirs
      .filter((dirPath) => typeof dirPath === 'string' && dirPath.trim() !== '')
      .flatMap((dirPath) =>
        findFilesByNameRecursive(path.resolve(dirPath), MCP_CONFIG_FILE_NAMES, CUSTOM_SCAN_DEPTH).map(
          (filePath) => ({
            sourceApp: this.sourceApp,
            filePath,
            containerKeys: AUTO_CONTAINER_KEYS,
            format: /\.ya?ml$/i.test(filePath) ? ('yaml' as const) : ('json' as const),
          }),
        ),
      );
    const { mcps, reports } = scanMcpConfigFiles([...explicitSpecs, ...directorySpecs]);
    const skills: DiscoveredSkill[] = [];
    const sources: DiscoverySourceReport[] = [...reports];

    for (const rawDir of context.customScanPaths.scanDirs) {
      if (typeof rawDir !== 'string' || rawDir.trim() === '') continue;
      const resolved = path.resolve(rawDir);
      if (!isDirectory(resolved)) {
        sources.push(sourceReport(this.sourceApp, resolved, 'missing', 0, 0, 'directory does not exist'));
        continue;
      }
      const hits = scanSkillTarget({
        sourceApp: this.sourceApp,
        targetPath: resolved,
        kind: 'skill',
        asSkillDir: true,
      });
      skills.push(...hits);
      if (hits.length > 0) sources.push(sourceReport(this.sourceApp, resolved, 'parsed', 0, hits.length));
    }

    for (const rawDir of context.customScanPaths.skillDirs) {
      if (typeof rawDir !== 'string' || rawDir.trim() === '') continue;
      const resolved = path.resolve(rawDir);

      if (isFile(resolved)) {
        const hits = scanSkillTarget({
          sourceApp: this.sourceApp,
          targetPath: resolved,
          kind: 'skill',
        });
        skills.push(...hits);
        if (hits.length > 0) sources.push(sourceReport(this.sourceApp, resolved, 'parsed', 0, hits.length));
        continue;
      }

      if (!isDirectory(resolved)) {
        sources.push(sourceReport(this.sourceApp, resolved, 'missing', 0, 0, 'directory does not exist'));
        continue;
      }

      const direct = scanSkillsContainer(this.sourceApp, resolved);
      if (direct.length > 0) {
        skills.push(...direct);
        sources.push(sourceReport(this.sourceApp, resolved, 'parsed', 0, direct.length));
        continue;
      }

      const recursive = scanSkillTarget({
        sourceApp: this.sourceApp,
        targetPath: resolved,
        kind: 'skill',
        asSkillDir: true,
      });
      if (recursive.length > 0) {
        skills.push(...recursive);
        sources.push(sourceReport(this.sourceApp, resolved, 'parsed', 0, recursive.length));
      }
    }

    return { mcps: dedupeMcps(mcps), skills: dedupeSkills(skills), sources };
  }
}