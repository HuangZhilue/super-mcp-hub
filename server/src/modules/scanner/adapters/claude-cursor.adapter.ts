/**
 * Claude (Desktop / Code) & Cursor adapter (SPEC §3.6).
 *
 * Read-only scan of:
 *  - `%APPDATA%/Claude/claude_desktop_config.json` (`mcpServers`)
 *  - `~/.claude.json` (`mcpServers`), `~/.claude/skills/`
 *  - `~/.cursor/mcp.json`, `<ws>/.cursor/mcp.json` (`mcpServers`)
 *  - `<ws>/.cursor/rules/*.mdc`, `<ws>/CLAUDE.md`
 */
import path from 'node:path';
import { inWorkspace, scanMcpConfigFiles, type McpConfigFileSpec } from './adapter.util.js';
import {
  isDirectory,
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
import { dedupeMcps, dedupeSkills } from './adapter.util.js';

const CLAUDE_CONTAINER_KEYS = ['mcpServers'] as const;

export class ClaudeCursorAdapter implements ScannerAdapter {
  readonly sourceApp = 'claude' as const;

  async scan(context: ScannerContext): Promise<AdapterScanResult> {
    const claudeSpecs: McpConfigFileSpec[] = [
      {
        sourceApp: 'claude',
        filePath: path.join(context.appDataDir, 'Claude', 'claude_desktop_config.json'),
        containerKeys: CLAUDE_CONTAINER_KEYS,
      },
      {
        sourceApp: 'claude',
        filePath: path.join(context.homeDir, '.claude.json'),
        containerKeys: CLAUDE_CONTAINER_KEYS,
      },
    ];

    const cursorSpecs: McpConfigFileSpec[] = [
      {
        sourceApp: 'cursor',
        filePath: path.join(context.homeDir, '.cursor', 'mcp.json'),
        containerKeys: CLAUDE_CONTAINER_KEYS,
      },
      ...context.workspaceRoots.map((root) => ({
        sourceApp: 'cursor' as const,
        filePath: inWorkspace(root, '.cursor', 'mcp.json'),
        containerKeys: CLAUDE_CONTAINER_KEYS,
      })),
    ];

    const claude = scanMcpConfigFiles(claudeSpecs);
    const cursor = scanMcpConfigFiles(cursorSpecs);

    const skills: DiscoveredSkill[] = [];
    const sources: DiscoverySourceReport[] = [...claude.reports, ...cursor.reports];

    const claudeSkillsDir = path.join(context.homeDir, '.claude', 'skills');
    if (isDirectory(claudeSkillsDir)) {
      const found = scanSkillsContainer('claude', claudeSkillsDir);
      if (found.length > 0) {
        skills.push(...found);
        sources.push(sourceReport('claude', claudeSkillsDir, 'parsed', 0, found.length));
      }
    }

    for (const root of context.workspaceRoots) {
      const rulesDir = path.join(root, '.cursor', 'rules');
      const rules = scanFlatFiles('cursor', rulesDir, '.mdc', 'rule');
      if (rules.length > 0) {
        skills.push(...rules);
        sources.push(sourceReport('cursor', rulesDir, 'parsed', 0, rules.length));
      }

      const claudeMd = path.join(root, 'CLAUDE.md');
      const instruction = scanSkillTarget({
        sourceApp: 'claude',
        targetPath: claudeMd,
        kind: 'instructions',
      });
      if (instruction.length > 0) {
        skills.push(...instruction);
        sources.push(sourceReport('claude', claudeMd, 'parsed', 0, instruction.length));
      }
    }

    return {
      mcps: dedupeMcps([...claude.mcps, ...cursor.mcps]),
      skills: dedupeSkills(skills),
      sources,
    };
  }
}