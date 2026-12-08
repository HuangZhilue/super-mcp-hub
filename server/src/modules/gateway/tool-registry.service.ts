import fs from 'node:fs';
import path from 'node:path';
import { resolveCodingMode, resolveProfile } from '../../core/config.store.js';
import { redactText } from '../../core/logger.js';
import { createFileTools, type FileToolsOptions } from '../dev-tools/file.tools.js';
import { createGitTools } from '../dev-tools/git.tools.js';
import { createShellTools, ShellJobManager } from '../dev-tools/shell.tools.js';
import {
  errorResult,
  truncateUtf8,
  type DevToolsRuntime,
  type RegisteredTool,
  type ToolAnnotations,
  type ToolCallResult,
  type ToolExecutionContext,
} from '../dev-tools/tool.util.js';
import { assertInWorkspace } from '../dev-tools/workspace.guard.js';

export const MAX_INSTRUCTIONS_BYTES = 8 * 1024;

export interface ListedMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
}

export class ToolAccessError extends Error {
  readonly toolName: string;

  constructor(toolName: string, message: string) {
    super(message);
    this.name = 'ToolAccessError';
    this.toolName = toolName;
  }
}

export interface ToolRegistryOptions {
  shellJobManager?: ShellJobManager;
  fileToolsOptions?: FileToolsOptions;
}

export class ToolRegistryService {
  private readonly runtime: DevToolsRuntime;
  private readonly shellJobManager: ShellJobManager;
  private readonly tools = new Map<string, RegisteredTool>();

  constructor(runtime: DevToolsRuntime, options: ToolRegistryOptions = {}) {
    this.runtime = runtime;
    const { tools: shellTools, jobManager } = createShellTools(runtime, options.shellJobManager);
    this.shellJobManager = jobManager;

    const allTools: RegisteredTool[] = [
      ...createFileTools(runtime, options.fileToolsOptions),
      ...createGitTools(runtime),
      ...shellTools,
    ];

    for (const tool of allTools) {
      this.tools.set(tool.name, tool);
    }
  }

  listTools(profileName?: string): ListedMcpTool[] {
    const config = this.runtime.getConfig();
    const profile = resolveProfile(config, profileName);
    const allowed = new Set(profile.enabledBuiltinTools);

    const listed: ListedMcpTool[] = [];
    for (const tool of this.tools.values()) {
      if (!allowed.has(tool.name)) continue;
      listed.push({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      });
    }
    return listed;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    context: ToolExecutionContext = {},
  ): Promise<ToolCallResult> {
    const config = this.runtime.getConfig();
    const profile = resolveProfile(config, context.profileName);

    const tool = this.tools.get(name);
    if (!tool) {
      throw new ToolAccessError(name, `Unknown tool: ${name}`);
    }
    if (!profile.enabledBuiltinTools.includes(name)) {
      throw new ToolAccessError(
        name,
        `Tool "${name}" is not enabled in the active profile`,
      );
    }

    try {
      return await tool.handler(args, context);
    } catch (error) {
      const msg = redactText(error instanceof Error ? error.message : String(error));
      this.runtime.logger.error('tool execution threw unexpected error', {
        toolName: name,
        error: msg,
      });
      return errorResult(`Tool "${name}" failed: ${msg}`);
    }
  }

  buildInstructions(profileName?: string, skillIndexPrompt?: string): string {
    const config = this.runtime.getConfig();
    const codingMode = resolveCodingMode(config, profileName);
    const activeProfileName =
      profileName && config.profiles[profileName] ? profileName : config.activeProfile;

    const modeSection =
      codingMode === 'direct'
        ? [
            '## Coding Workflow (codingMode: direct)',
            '- Explore first using `fs_batch_read` (up to 10 snippets per call) and `fs_search` / `fs_list`.',
            '- Before editing files in a Git repo, create a safety snapshot via `git_checkpoint`.',
            '- Apply changes directly with `fs_edit` (supports multi-patch atomic `edits[]`) or `fs_write_new`, whether small or large.',
            '- Verify changes by running build/test commands with `exec_start` (and `exec_poll` / `exec_kill` for longer jobs).',
            '- Summarize your final changes with a ```diff block (or `git_diff` output) and attach the Diff review link if available.',
          ].join('\n')
        : [
            '## Coding Workflow (codingMode: handoff)',
            '- Small, localized edits may be applied directly with `fs_edit` after `git_checkpoint`.',
            '- For multi-file features or large refactors, write a complete, actionable implementation plan to `GEMINI_TASK.md` in the project root (via `fs_write_new` with `overwrite=true`) so local Antigravity can execute it.',
            '- Once the user confirms local execution is complete, verify the result using `git_diff` and `exec_start`.',
          ].join('\n');

    const roots = config.workspaceRoots;
    const discoveredGuides: string[] = [];

    for (const root of roots) {
      let realRoot: string;
      try {
        realRoot = assertInWorkspace(root, roots, {
          extraBlockedDirs: this.runtime.extraBlockedDirs,
          homeDir: this.runtime.homeDir,
          repoRoot: this.runtime.repoRoot,
          configPath: this.runtime.env.configPath,
          dataDir: this.runtime.env.dataDir,
        });
      } catch {
        continue;
      }

      for (const guideName of ['AGENTS.md', 'GEMINI.md']) {
        const candidate = path.join(realRoot, guideName);
        try {
          if (fs.statSync(candidate).isFile()) {
            discoveredGuides.push(candidate);
          }
        } catch {
          /* ignore missing guide file */
        }
      }
    }

    const workspaceSection = [
      '## Configured Workspaces',
      `Active Profile: ${activeProfileName} (codingMode=${codingMode})`,
      roots.length > 0
        ? roots.map((r) => `- ${r}`).join('\n')
        : '- (none configured; configure workspaceRoots in Admin console)',
      discoveredGuides.length > 0
        ? `Project instruction files found (read before editing):\n${discoveredGuides.map((g) => `- ${g}`).join('\n')}`
        : 'Project instruction files: none detected in configured workspaceRoots.',
    ].join('\n');

    const sections = [
      '# Super MCP Hub Remote Development Gateway',
      modeSection,
      workspaceSection,
    ];

    if (skillIndexPrompt && skillIndexPrompt.trim() !== '') {
      sections.push(skillIndexPrompt.trim());
    }

    return truncateUtf8(
      sections.join('\n\n'),
      MAX_INSTRUCTIONS_BYTES,
      '\n...[instructions truncated to 8KB]',
    );
  }

  getJobManager(): ShellJobManager {
    return this.shellJobManager;
  }

  async dispose(): Promise<void> {
    await this.shellJobManager.dispose();
  }
}
