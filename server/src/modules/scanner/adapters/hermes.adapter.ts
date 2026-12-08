/**
 * Hermes Agent adapter (SPEC §3.6).
 *
 * Read-only scan of `%LOCALAPPDATA%/hermes/config.yaml` and
 * `~/.hermes/config.yaml`, whose MCP servers live under the YAML top-level key
 * **`mcp_servers`**, plus the bundled `SKILL.md` files in the matching
 * `skills` directories.
 */
import path from 'node:path';
import { scanMcpConfigFiles, type McpConfigFileSpec } from './adapter.util.js';
import { isDirectory, scanSkillsContainer, sourceReport } from '../scan.util.js';
import type {
  AdapterScanResult,
  DiscoveredSkill,
  DiscoverySourceReport,
  ScannerAdapter,
  ScannerContext,
} from '../scanner.types.js';
import { dedupeMcps, dedupeSkills } from './adapter.util.js';

const HERMES_CONTAINER_KEYS = ['mcp_servers', 'mcpServers'] as const;

export class HermesAdapter implements ScannerAdapter {
  readonly sourceApp = 'hermes' as const;

  async scan(context: ScannerContext): Promise<AdapterScanResult> {
    const specs: McpConfigFileSpec[] = [
      {
        sourceApp: this.sourceApp,
        filePath: path.join(context.localAppDataDir, 'hermes', 'config.yaml'),
        containerKeys: HERMES_CONTAINER_KEYS,
        format: 'yaml',
      },
      {
        sourceApp: this.sourceApp,
        filePath: path.join(context.homeDir, '.hermes', 'config.yaml'),
        containerKeys: HERMES_CONTAINER_KEYS,
        format: 'yaml',
      },
    ];

    const { mcps, reports } = scanMcpConfigFiles(specs);
    const skills: DiscoveredSkill[] = [];
    const sources: DiscoverySourceReport[] = [...reports];

    for (const container of [
      path.join(context.localAppDataDir, 'hermes', 'skills'),
      path.join(context.homeDir, '.hermes', 'skills'),
    ]) {
      if (!isDirectory(container)) continue;
      const found = scanSkillsContainer(this.sourceApp, container);
      if (found.length > 0) {
        skills.push(...found);
        sources.push(sourceReport(this.sourceApp, container, 'parsed', 0, found.length));
      }
    }

    return { mcps: dedupeMcps(mcps), skills: dedupeSkills(skills), sources };
  }
}