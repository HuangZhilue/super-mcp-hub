/**
 * VS Code & GitHub Copilot adapter (SPEC §3.6).
 *
 * Read-only scan of:
 *  - `%APPDATA%/Code/User/mcp.json`, `%APPDATA%/Code - Insiders/User/mcp.json`
 *    and `<ws>/.vscode/mcp.json` — top-level key **`servers`**
 *  - `~/.copilot/mcp-config.json` and `<ws>/.mcp.json` — top-level key **`mcpServers`**
 *  - `.github/copilot-instructions.md`, `.github/instructions/*.instructions.md`,
 *    `.github/skills/`, `~/.copilot/skills/`
 *
 * `${input:...}` / `${env:...}` placeholders are surfaced so the console can
 * flag entries that need manual values before importing.
 */
import path from 'node:path';
import { inWorkspace, scanMcpConfigFiles, type McpConfigFileSpec } from './adapter.util.js';
import {
  isDirectory,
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

const VSCODE_CONTAINER_KEYS = ['servers'] as const;
const COPILOT_CONTAINER_KEYS = ['mcpServers'] as const;

export class VscodeCopilotAdapter implements ScannerAdapter {
  readonly sourceApp = 'vscode' as const;

  async scan(context: ScannerContext): Promise<AdapterScanResult> {
    const vsCodeSpecs: McpConfigFileSpec[] = [
      {
        sourceApp: this.sourceApp,
        filePath: path.join(context.appDataDir, 'Code', 'User', 'mcp.json'),
        containerKeys: VSCODE_CONTAINER_KEYS,
      },
      {
        sourceApp: this.sourceApp,
        filePath: path.join(context.appDataDir, 'Code - Insiders', 'User', 'mcp.json'),
        containerKeys: VSCODE_CONTAINER_KEYS,
      },
      ...context.workspaceRoots.map((root) => ({
        sourceApp: this.sourceApp,
        filePath: inWorkspace(root, '.vscode', 'mcp.json'),
        containerKeys: VSCODE_CONTAINER_KEYS,
      })),
    ];

    const copilotSpecs: McpConfigFileSpec[] = [
      {
        sourceApp: this.sourceApp,
        filePath: path.join(context.homeDir, '.copilot', 'mcp-config.json'),
        containerKeys: COPILOT_CONTAINER_KEYS,
      },
      ...context.workspaceRoots.map((root) => ({
        sourceApp: this.sourceApp,
        filePath: inWorkspace(root, '.mcp.json'),
        containerKeys: COPILOT_CONTAINER_KEYS,
      })),
    ];

    const vsCode = scanMcpConfigFiles(vsCodeSpecs);
    const copilot = scanMcpConfigFiles(copilotSpecs);

    const skills: DiscoveredSkill[] = [];
    const sources: DiscoverySourceReport[] = [...vsCode.reports, ...copilot.reports];

    for (const container of [
      path.join(context.homeDir, '.copilot', 'skills'),
      ...context.workspaceRoots.map((root) => inWorkspace(root, '.github', 'skills')),
    ]) {
      if (!isDirectory(container)) continue;
      const found = scanSkillsContainer(this.sourceApp, container);
      if (found.length > 0) {
        skills.push(...found);
        sources.push(sourceReport(this.sourceApp, container, 'parsed', 0, found.length));
      }
    }

    for (const root of context.workspaceRoots) {
      const instructionTargets = [
        path.join(root, '.github', 'copilot-instructions.md'),
        path.join(root, '.github', 'instructions'),
      ];
      for (const target of instructionTargets) {
        const hits = scanSkillTarget({
          sourceApp: this.sourceApp,
          targetPath: target,
          kind: 'instructions',
          extension: '.md',
                });
        if (hits.length > 0) {
          skills.push(...hits);
          sources.push(sourceReport(this.sourceApp, target, 'parsed', 0, hits.length));
        }
      }
    }

    return {
      mcps: dedupeMcps([...vsCode.mcps, ...copilot.mcps]),
      skills: dedupeSkills(skills),
      sources,
    };
  }
}