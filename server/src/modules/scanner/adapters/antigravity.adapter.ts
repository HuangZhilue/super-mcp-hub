/**
 * Antigravity / Gemini CLI adapter (SPEC §3.6).
 *
 * Read-only scan of:
 *  - `~/.gemini/config/mcp_config.json` and the legacy
 *    `~/.gemini/antigravity/mcp_config.json`
 *  - `<ws>/.agents/mcp_config.json`
 *  - plugin bundles under `~/.gemini/config/plugins/*` and `<ws>/.agents/plugins/*`
 *    (bundled MCP configs + skills)
 *  - skills/rules: `~/.gemini/config/skills`, `~/.gemini/skills`,
 *    `~/.gemini/antigravity-cli/skills`, `<ws>/.agents/skills`,
 *    `<ws>/.agents/rules/*.md`, `AGENTS.md`, `GEMINI.md`
 */
import fs from 'node:fs';
import path from 'node:path';
import { dedupeMcps, dedupeSkills, inWorkspace, scanMcpConfigFiles, type McpConfigFileSpec } from './adapter.util.js';
import { isDirectory, scanSkillsContainer, scanSkillTarget, sourceReport } from '../scan.util.js';
import type {
  AdapterScanResult,
  DiscoveredSkill,
  DiscoverySourceReport,
  ScannerAdapter,
  ScannerContext,
} from '../scanner.types.js';

const ANTIGRAVITY_CONTAINER_KEYS = ['mcpServers', 'servers', 'mcp_servers'] as const;
const PLUGIN_MCP_FILE_NAMES = ['mcp_config.json', 'mcp.json', '.mcp.json'];
const PLUGIN_SCAN_DEPTH = 2;

export class AntigravityAdapter implements ScannerAdapter {
  readonly sourceApp = 'antigravity' as const;

  async scan(context: ScannerContext): Promise<AdapterScanResult> {
    const specs: McpConfigFileSpec[] = [
      {
        sourceApp: this.sourceApp,
        filePath: path.join(context.homeDir, '.gemini', 'config', 'mcp_config.json'),
        containerKeys: ANTIGRAVITY_CONTAINER_KEYS,
      },
      {
        sourceApp: this.sourceApp,
        filePath: path.join(context.homeDir, '.gemini', 'antigravity', 'mcp_config.json'),
        containerKeys: ANTIGRAVITY_CONTAINER_KEYS,
      },
      ...context.workspaceRoots.map((root) => ({
        sourceApp: this.sourceApp,
        filePath: inWorkspace(root, '.agents', 'mcp_config.json'),
        containerKeys: ANTIGRAVITY_CONTAINER_KEYS,
      })),
    ];

    // Plugin directories bundle their own MCP configs and skills.
    const pluginDirs = [
      path.join(context.homeDir, '.gemini', 'config', 'plugins'),
      ...context.workspaceRoots.map((root) => inWorkspace(root, '.agents', 'plugins')),
    ];
    for (const pluginRoot of pluginDirs) {
      for (const pluginDir of listPluginDirs(pluginRoot)) {
        for (const mcpFile of findPluginMcpFiles(pluginDir, PLUGIN_SCAN_DEPTH)) {
          specs.push({
            sourceApp: this.sourceApp,
            filePath: mcpFile,
            containerKeys: ANTIGRAVITY_CONTAINER_KEYS,
          });
        }
      }
    }

    const { mcps, reports } = scanMcpConfigFiles(specs);
    const skills: DiscoveredSkill[] = [];
    const sources: DiscoverySourceReport[] = [...reports];

    for (const pluginRoot of pluginDirs) {
      for (const pluginDir of listPluginDirs(pluginRoot)) {
        const pluginSkills = scanSkillsContainer(this.sourceApp, path.join(pluginDir, 'skills'));
        if (pluginSkills.length > 0) {
          skills.push(...pluginSkills);
          sources.push(
            sourceReport(this.sourceApp, path.join(pluginDir, 'skills'), 'parsed', 0, pluginSkills.length),
          );
        }
      }
    }

    const homeSkillContainers = [
      path.join(context.homeDir, '.gemini', 'config', 'skills'),
      path.join(context.homeDir, '.gemini', 'skills'),
      path.join(context.homeDir, '.gemini', 'antigravity-cli', 'skills'),
    ];
    for (const container of homeSkillContainers) {
          skills.push(...collectContainer(this.sourceApp, container, sources));
    }

    for (const root of context.workspaceRoots) {
      const wsSkills = path.join(root, '.agents', 'skills');
          skills.push(...collectContainer(this.sourceApp, wsSkills, sources));

      const wsRules = scanSkillTarget({
        sourceApp: this.sourceApp,
        targetPath: path.join(root, '.agents', 'rules'),
        kind: 'rule',
        extension: '.md',
      });
      if (wsRules.length > 0) {
        skills.push(...wsRules);
        sources.push(
          sourceReport(this.sourceApp, path.join(root, '.agents', 'rules'), 'parsed', 0, wsRules.length),
        );
      }

      for (const instructionFile of ['AGENTS.md', 'GEMINI.md']) {
        const target = path.join(root, instructionFile);
        const hits = scanSkillTarget({
          sourceApp: this.sourceApp,
          targetPath: target,
          kind: 'instructions',
        });
        if (hits.length > 0) {
          skills.push(...hits);
          sources.push(sourceReport(this.sourceApp, target, 'parsed', 0, hits.length));
        }
      }
    }

    return { mcps: dedupeMcps(mcps), skills: dedupeSkills(skills), sources };
  }
}

function collectContainer(
  sourceApp: 'antigravity',
  container: string,
  sources: DiscoverySourceReport[],
): DiscoveredSkill[] {
  if (!isDirectory(container)) return [];
  const found = scanSkillsContainer(sourceApp, container);
  if (found.length > 0) {
    sources.push(sourceReport(sourceApp, container, 'parsed', 0, found.length));
  }
  return found;
}

function listPluginDirs(pluginRoot: string): string[] {
  if (!isDirectory(pluginRoot)) return [];
  try {
    return fs
      .readdirSync(pluginRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(pluginRoot, entry.name))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function findPluginMcpFiles(dir: string, depth: number): string[] {
  const results: string[] = [];
  const walk = (current: string, remaining: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = path.join(current, entry.name);
      if (entry.isFile() && PLUGIN_MCP_FILE_NAMES.includes(entry.name.toLowerCase())) {
        results.push(child);
      } else if (entry.isDirectory() && remaining > 0 && entry.name !== 'node_modules') {
        walk(child, remaining - 1);
      }
    }
  };
  walk(dir, depth);
  return results;
}