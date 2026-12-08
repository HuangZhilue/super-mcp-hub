/**
 * Global shared `.agents` adapter (`%USERPROFILE%\.agents`).
 *
 * Strictly read-only scan of the user-level shared agent assets directory:
 *  - `~/.agents/mcp_config.json`
 *  - `~/.agents/plugins/*` (bundled MCP configs & skills)
 *  - `~/.agents/skills/` (directory-based `SKILL.md` including nested subdirs)
 *  - `~/.agents/rules/*.md`
 *  - `~/.agents/AGENTS.md`
 *
 * When these assets are linked into Antigravity, Claude, Copilot, or Hermes via
 * Windows `mklink` (`/D`, `/J`, `/H`), `DiscoveryService` deduplicates by real
 * target path and preserves this canonical `shared-agents` entry while tagging
 * `sharedWith`.
 */
import path from 'node:path';
import {
  dedupeMcps,
  dedupeSkills,
  scanMcpConfigFiles,
  type McpConfigFileSpec,
} from './adapter.util.js';
import {
  findFilesByNameRecursive,
  isDirectory,
  listSubdirectories,
  scanFlatFiles,
  scanSkillsContainer,
  scanSkillTarget,
  sourceReport,
} from '../scan.util.js';
import type {
  AdapterScanResult,
  DiscoveredSkill,
  DiscoverySourceReport,
  ScannerAdapter,
  ScannerContext,
} from '../scanner.types.js';

const SHARED_CONTAINER_KEYS = ['mcpServers', 'servers', 'mcp_servers'] as const;
const PLUGIN_MCP_FILE_NAMES = ['mcp_config.json', 'mcp.json', '.mcp.json'] as const;
const PLUGIN_SCAN_DEPTH = 2;

export class SharedAgentsAdapter implements ScannerAdapter {
  readonly sourceApp = 'shared-agents' as const;

  async scan(context: ScannerContext): Promise<AdapterScanResult> {
    const sharedRoot = path.join(context.homeDir, '.agents');
    if (!isDirectory(sharedRoot)) {
      return { mcps: [], skills: [], sources: [] };
    }

    const specs: McpConfigFileSpec[] = [
      {
        sourceApp: this.sourceApp,
        filePath: path.join(sharedRoot, 'mcp_config.json'),
        containerKeys: SHARED_CONTAINER_KEYS,
      },
    ];

    const pluginsRoot = path.join(sharedRoot, 'plugins');
    const pluginDirs = listSubdirectories(pluginsRoot);
    for (const pluginDir of pluginDirs) {
      for (const mcpFile of findFilesByNameRecursive(pluginDir, PLUGIN_MCP_FILE_NAMES, PLUGIN_SCAN_DEPTH)) {
        specs.push({
          sourceApp: this.sourceApp,
          filePath: mcpFile,
          containerKeys: SHARED_CONTAINER_KEYS,
        });
      }
    }

    const { mcps, reports } = scanMcpConfigFiles(specs);
    const skills: DiscoveredSkill[] = [];
    const sources: DiscoverySourceReport[] = [...reports];

    for (const pluginDir of pluginDirs) {
      const pluginSkillsDir = path.join(pluginDir, 'skills');
      const pluginSkills = scanSkillsContainer(this.sourceApp, pluginSkillsDir);
      if (pluginSkills.length > 0) {
        skills.push(...pluginSkills);
        sources.push(sourceReport(this.sourceApp, pluginSkillsDir, 'parsed', 0, pluginSkills.length));
      }
    }

    const skillsDir = path.join(sharedRoot, 'skills');
    if (isDirectory(skillsDir)) {
      const found = scanSkillsContainer(this.sourceApp, skillsDir);
      if (found.length > 0) {
        skills.push(...found);
        sources.push(sourceReport(this.sourceApp, skillsDir, 'parsed', 0, found.length));
      }
    }

    const rulesDir = path.join(sharedRoot, 'rules');
    const rules = scanFlatFiles(this.sourceApp, rulesDir, '.md', 'rule');
    if (rules.length > 0) {
      skills.push(...rules);
      sources.push(sourceReport(this.sourceApp, rulesDir, 'parsed', 0, rules.length));
    }

    const agentsMdPath = path.join(sharedRoot, 'AGENTS.md');
    const agentsDocs = scanSkillTarget({
      sourceApp: this.sourceApp,
      targetPath: agentsMdPath,
      kind: 'instructions',
    });
    if (agentsDocs.length > 0) {
      skills.push(...agentsDocs);
      sources.push(sourceReport(this.sourceApp, agentsMdPath, 'parsed', 0, agentsDocs.length));
    }

    return { mcps: dedupeMcps(mcps), skills: dedupeSkills(skills), sources };
  }
}
