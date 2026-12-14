import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { AuditService } from '../../core/audit.service.js';
import {
  resolveCodingMode,
  resolveProfile,
  type HubConfig,
  type ProfileConfig,
} from '../../core/config.store.js';
import { redactText } from '../../core/logger.js';
import { createFileTools, type FileToolsOptions } from '../dev-tools/file.tools.js';
import { createGitTools } from '../dev-tools/git.tools.js';
import { createShellTools, ShellJobManager } from '../dev-tools/shell.tools.js';
import {
  errorResult,
  formatZodError,
  textResult,
  truncateUtf8,
  type DevToolsRuntime,
  type RegisteredTool,
  type ToolAnnotations,
  type ToolCallResult,
  type ToolExecutionContext,
} from '../dev-tools/tool.util.js';
import { assertInWorkspace } from '../dev-tools/workspace.guard.js';
import {
  McpPoolService,
  parseNamespacedToolName,
  sanitizeServerId,
} from '../mcp-pool/mcp-pool.service.js';
import { createSkillTools, SkillsService } from '../skills/skills.service.js';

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
  skillsService?: SkillsService;
  mcpPool?: McpPoolService;
  auditService?: AuditService;
}

export interface CatalogToolEntry extends ListedMcpTool {
  category: 'builtin' | 'skill' | 'external';
  serverId?: string;
}

const META_TOOL_NAMES = [
  'hub_discover_tools',
  'hub_get_tool_schema',
  'hub_invoke_readonly',
  'hub_invoke_tool',
] as const;

const META_TOOL_SET = new Set<string>(META_TOOL_NAMES);
const MAX_INLINE_SCHEMA_TOOLS = 8;

const META_TOOLS: ListedMcpTool[] = [
  {
    name: 'hub_discover_tools',
    description:
      'Discover enabled Hub tools (built-in dev tools, skills, and external MCP tools) with optional query, category, or serverId filters. Also returns configured workspaceRoots and automatically includes inputSchema inline when <= 8 tools match (unless includeSchema=false).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional case-insensitive search substring.' },
        category: {
          type: 'string',
          enum: ['all', 'builtin', 'skill', 'external'],
          description: 'Filter by tool category.',
        },
        serverId: {
          type: 'string',
          description: 'Filter external MCP tools by serverId.',
        },
        includeSchema: {
          type: 'boolean',
          default: true,
          description: 'Include full inputSchema inline when matched tools <= 8 (default true).',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'hub_get_tool_schema',
    description:
      'Fetch the full JSON inputSchema and annotations for a specific authorized tool before invoking it.',
    inputSchema: {
      type: 'object',
      properties: {
        toolName: { type: 'string', description: 'Exact tool name returned by hub_discover_tools.' },
      },
      required: ['toolName'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'hub_invoke_readonly',
    description:
      'Invoke an authorized READ-ONLY Hub tool (annotations.readOnlyHint === true) by name. Rejects write/mutating tools with guidance to use hub_invoke_tool instead.',
    inputSchema: {
      type: 'object',
      properties: {
        toolName: { type: 'string', description: 'Exact authorized read-only tool name to invoke.' },
        arguments: {
          type: 'object',
          description: 'Arguments object matching the target tool inputSchema.',
          additionalProperties: true,
        },
      },
      required: ['toolName'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'hub_invoke_tool',
    description:
      'Invoke any authorized Hub tool (including write/edit/git/shell tools with side effects) by name with its arguments object.',
    inputSchema: {
      type: 'object',
      properties: {
        toolName: { type: 'string', description: 'Exact authorized tool name to invoke.' },
        arguments: {
          type: 'object',
          description: 'Arguments object matching the target tool inputSchema.',
          additionalProperties: true,
        },
      },
      required: ['toolName'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
];

const discoverArgsSchema = z.object({
  query: z.string().optional(),
  category: z.enum(['all', 'builtin', 'skill', 'external']).default('all'),
  serverId: z.string().optional(),
  includeSchema: z.boolean().default(true),
});

const getSchemaArgsSchema = z.object({
  toolName: z.string().min(1),
});

const invokeToolArgsSchema = z.object({
  toolName: z.string().min(1),
  arguments: z.record(z.unknown()).default({}),
});

function summarizeResult(result: ToolCallResult): { resultSummary?: string; error?: string } {
  const textParts: string[] = [];
  let imageCount = 0;
  let audioCount = 0;
  let resourceCount = 0;

  for (const block of result.content) {
    if (block.type === 'text') {
      textParts.push(block.text);
    } else if (block.type === 'image') {
      imageCount++;
    } else if (block.type === 'audio') {
      audioCount++;
    } else if (block.type === 'resource') {
      resourceCount++;
    }
  }

  const extras: string[] = [];
  if (imageCount > 0) extras.push(`${imageCount} image(s)`);
  if (audioCount > 0) extras.push(`${audioCount} audio(s)`);
  if (resourceCount > 0) extras.push(`${resourceCount} resource(s)`);

  const joinedText = textParts.join('\n').trim();
  const combined =
    joinedText && extras.length > 0
      ? `${joinedText} [${extras.join(', ')}]`
      : joinedText || extras.join(', ') || '(empty)';

  if (result.isError) {
    return { error: combined };
  }
  return { resultSummary: combined };
}

function isExternalToolAllowed(
  whitelist: '*' | string[],
  rawToolName: string,
  namespacedName: string,
): boolean {
  if (whitelist === '*') return true;
  return whitelist.includes(rawToolName) || whitelist.includes(namespacedName);
}

export class ToolRegistryService {
  private readonly runtime: DevToolsRuntime;
  private readonly shellJobManager: ShellJobManager;
  private readonly skillsService: SkillsService;
  private readonly mcpPool: McpPoolService;
  private readonly auditService?: AuditService;
  private readonly tools = new Map<string, RegisteredTool>();

  constructor(runtime: DevToolsRuntime, options: ToolRegistryOptions = {}) {
    this.runtime = runtime;
    const { tools: shellTools, jobManager } = createShellTools(runtime, options.shellJobManager);
    this.shellJobManager = jobManager;
    this.skillsService =
      options.skillsService ??
      new SkillsService({
        getConfig: runtime.getConfig,
        logger: runtime.logger.child('skills'),
      });
    this.mcpPool =
      options.mcpPool ??
      new McpPoolService({
        getConfig: runtime.getConfig,
        logger: runtime.logger.child('mcp-pool'),
      });
    this.auditService = options.auditService;

    const allTools: RegisteredTool[] = [
      ...createFileTools(runtime, options.fileToolsOptions),
      ...createGitTools(runtime),
      ...shellTools,
      ...createSkillTools(this.skillsService, runtime),
    ];

    for (const tool of allTools) {
      this.tools.set(tool.name, tool);
    }
  }

  private resolveActiveProfileName(config: HubConfig, profileName?: string): string {
    return profileName && config.profiles[profileName] ? profileName : config.activeProfile;
  }

  private resolveExternalTarget(
    config: HubConfig,
    profile: ProfileConfig,
    namespacedName: string,
  ): { serverId: string; rawToolName: string } | undefined {
    const parsed = parseNamespacedToolName(namespacedName);
    if (!parsed) return undefined;

    for (const [serverId, serverCfg] of Object.entries(config.externalMcps)) {
      if (serverCfg.enabled === false) continue;
      if (sanitizeServerId(serverId) !== parsed.safeServerId) continue;
      const whitelist = profile.enabledMcpServers[serverId];
      if (!whitelist) continue;
      if (!isExternalToolAllowed(whitelist, parsed.rawToolName, namespacedName)) continue;
      return { serverId, rawToolName: parsed.rawToolName };
    }

    return undefined;
  }

  /**
   * Resolves the full authorized catalog (built-in dev tools, skill tools, and
   * whitelisted external MCP tools) for the target profile, independent of
   * `exposeMode`.
   */
  async resolveEnabledCatalog(profileName?: string): Promise<CatalogToolEntry[]> {
    const config = this.runtime.getConfig();
    const profile = resolveProfile(config, profileName);
    const allowedBuiltins = new Set(profile.enabledBuiltinTools);
    const allowAllBuiltins = allowedBuiltins.has('*');

    const catalog: CatalogToolEntry[] = [];
    for (const tool of this.tools.values()) {
      if (!allowAllBuiltins && !allowedBuiltins.has(tool.name)) continue;
      catalog.push({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
        category: tool.name.startsWith('skill_') ? 'skill' : 'builtin',
      });
    }

    const externalEntries = Object.entries(profile.enabledMcpServers);
    if (externalEntries.length > 0) {
      const serverResults = await Promise.all(
        externalEntries.map(async ([serverId, whitelist]) => {
          if (Array.isArray(whitelist) && whitelist.length === 0) return [];
          const serverCfg = config.externalMcps[serverId];
          if (!serverCfg || serverCfg.enabled === false) return [];

          try {
            const tools = await this.mcpPool.listToolsForServer(serverId);
            return tools
              .filter((tool) => isExternalToolAllowed(whitelist, tool.rawName, tool.name))
              .map<CatalogToolEntry>((tool) => ({
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
                annotations: tool.annotations,
                category: 'external',
                serverId,
              }));
          } catch (error) {
            this.runtime.logger.warn('failed to list tools from external MCP server', {
              serverId,
              error: redactText(error instanceof Error ? error.message : String(error)),
            });
            return [];
          }
        }),
      );

      for (const list of serverResults) {
        catalog.push(...list);
      }
    }

    return catalog;
  }

  /**
   * Every registered built-in/skill tool, independent of the active profile.
   * The Phase 6 exposure matrix needs the *full* catalog to render checkboxes
   * for tools that are currently switched off.
   */
  listAvailableBuiltinTools(): CatalogToolEntry[] {
    return [...this.tools.values()].map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: tool.annotations,
      category: tool.name.startsWith('skill_') ? 'skill' : 'builtin',
    }));
  }

  async listTools(profileName?: string): Promise<ListedMcpTool[]> {
    const config = this.runtime.getConfig();
    if (config.exposeMode === 'meta') {
      return META_TOOLS;
    }

    const catalog = await this.resolveEnabledCatalog(profileName);
    return catalog.map(({ name, description, inputSchema, annotations }) => ({
      name,
      description,
      inputSchema,
      annotations,
    }));
  }

  private async executeUnderlyingTool(
    toolName: string,
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<{ result: ToolCallResult; serverId?: string }> {
    const config = this.runtime.getConfig();
    const profile = resolveProfile(config, context.profileName);

    const builtin = this.tools.get(toolName);
    if (builtin) {
      if (
        !profile.enabledBuiltinTools.includes('*') &&
        !profile.enabledBuiltinTools.includes(toolName)
      ) {
        throw new ToolAccessError(
          toolName,
          `Tool "${toolName}" is not enabled in the active profile`,
        );
      }
      if (config.readOnlyMode && builtin.annotations.readOnlyHint !== true) {
        throw new ToolAccessError(
          toolName,
          `Hub is in read-only mode (readOnlyMode=true); write/mutating tool "${toolName}" is blocked. Switch to writable mode in the local Admin console or Cockpit panel first.`,
        );
      }
      const result = await builtin.handler(args, context);
      return { result };
    }

    const externalTarget = this.resolveExternalTarget(config, profile, toolName);
    if (externalTarget) {
      if (config.readOnlyMode) {
        const descriptors = await this.mcpPool.listToolsForServer(externalTarget.serverId);
        const descriptor = descriptors.find(
          (d) => d.rawName === externalTarget.rawToolName || d.name === toolName,
        );
        if (!descriptor || descriptor.annotations.readOnlyHint !== true) {
          throw new ToolAccessError(
            toolName,
            `Hub is in read-only mode (readOnlyMode=true); external write/mutating tool "${toolName}" is blocked. Switch to writable mode in the local Admin console or Cockpit panel first.`,
          );
        }
      }
      const result = await this.mcpPool.callServerTool(
        externalTarget.serverId,
        externalTarget.rawToolName,
        args,
      );
      return { result, serverId: externalTarget.serverId };
    }

    const parsed = parseNamespacedToolName(toolName);
    if (parsed) {
      const configuredServer = Object.keys(config.externalMcps).find(
        (id) => sanitizeServerId(id) === parsed.safeServerId,
      );
      if (configuredServer) {
        throw new ToolAccessError(
          toolName,
          `Tool "${toolName}" is disabled or not permitted in the active profile`,
        );
      }
    }

    throw new ToolAccessError(toolName, `Unknown tool: ${toolName}`);
  }

  private async executeMetaTool(
    name: string,
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<{ result: ToolCallResult; serverId?: string }> {
    if (name === 'hub_discover_tools') {
      const parsed = discoverArgsSchema.safeParse(args ?? {});
      if (!parsed.success) return { result: errorResult(formatZodError(parsed.error)) };

      let items = await this.resolveEnabledCatalog(context.profileName);
      if (parsed.data.category !== 'all') {
        items = items.filter((item) => item.category === parsed.data.category);
      }
      if (parsed.data.serverId) {
        const targetServer = parsed.data.serverId.trim();
        const safeTarget = sanitizeServerId(targetServer);
        items = items.filter(
          (item) =>
            item.serverId === targetServer ||
            (item.serverId !== undefined && sanitizeServerId(item.serverId) === safeTarget),
        );
      }
      if (parsed.data.query) {
        const needle = parsed.data.query.trim().toLowerCase();
        items = items.filter(
          (item) =>
            item.name.toLowerCase().includes(needle) ||
            item.description.toLowerCase().includes(needle) ||
            (item.serverId?.toLowerCase().includes(needle) ?? false),
        );
      }

      const config = this.runtime.getConfig();
      const inlineSchemas =
        parsed.data.includeSchema !== false && items.length <= MAX_INLINE_SCHEMA_TOOLS;

      const payload = {
        total: items.length,
        inlineSchemasIncluded: inlineSchemas,
        readOnlyMode: config.readOnlyMode,
        requireIsolatedBranch: config.requireIsolatedBranch,
        allowedWriteBranchPrefixes: config.allowedWriteBranchPrefixes,
        workspaceRoots: config.workspaceRoots,
        tools: items.map((item) => ({
          name: item.name,
          category: item.category,
          ...(item.serverId ? { serverId: item.serverId } : {}),
          readOnlyHint: item.annotations.readOnlyHint,
          description: item.description,
          annotations: item.annotations,
          ...(inlineSchemas ? { inputSchema: item.inputSchema } : {}),
        })),
      };
      return { result: textResult(JSON.stringify(payload, null, 2)) };
    }

    if (name === 'hub_get_tool_schema') {
      const parsed = getSchemaArgsSchema.safeParse(args ?? {});
      if (!parsed.success) return { result: errorResult(formatZodError(parsed.error)) };

      const targetName = parsed.data.toolName;
      if (META_TOOL_SET.has(targetName)) {
        throw new ToolAccessError(
          targetName,
          `Tool "${targetName}" is a meta router tool and cannot be inspected here`,
        );
      }

      const catalog = await this.resolveEnabledCatalog(context.profileName);
      const found = catalog.find((item) => item.name === targetName);
      if (!found) {
        throw new ToolAccessError(
          targetName,
          `Tool "${targetName}" is unknown or not enabled in the active profile`,
        );
      }

      return {
        result: textResult(
          JSON.stringify(
            {
              name: found.name,
              category: found.category,
              ...(found.serverId ? { serverId: found.serverId } : {}),
              description: found.description,
              inputSchema: found.inputSchema,
              annotations: found.annotations,
            },
            null,
            2,
          ),
        ),
        ...(found.serverId ? { serverId: found.serverId } : {}),
      };
    }

    if (name === 'hub_invoke_readonly') {
      const parsed = invokeToolArgsSchema.safeParse(args ?? {});
      if (!parsed.success) return { result: errorResult(formatZodError(parsed.error)) };

      const targetName = parsed.data.toolName;
      if (META_TOOL_SET.has(targetName)) {
        throw new ToolAccessError(
          targetName,
          `Meta tool "${targetName}" cannot be invoked recursively`,
        );
      }

      const config = this.runtime.getConfig();
      const profile = resolveProfile(config, context.profileName);
      let effectiveReadOnly = false;
      let targetServerId: string | undefined;

      const builtin = this.tools.get(targetName);
      if (builtin) {
        if (
          !profile.enabledBuiltinTools.includes('*') &&
          !profile.enabledBuiltinTools.includes(targetName)
        ) {
          throw new ToolAccessError(
            targetName,
            `Tool "${targetName}" is not enabled in the active profile`,
          );
        }
        effectiveReadOnly = builtin.annotations.readOnlyHint === true;
      } else {
        const externalTarget = this.resolveExternalTarget(config, profile, targetName);
        if (!externalTarget) {
          const parsedExt = parseNamespacedToolName(targetName);
          if (parsedExt) {
            const configuredServer = Object.keys(config.externalMcps).find(
              (id) => sanitizeServerId(id) === parsedExt.safeServerId,
            );
            if (configuredServer) {
              throw new ToolAccessError(
                targetName,
                `Tool "${targetName}" is disabled or not permitted in the active profile`,
              );
            }
          }
          throw new ToolAccessError(targetName, `Unknown tool: ${targetName}`);
        }

        targetServerId = externalTarget.serverId;
        const descriptors = await this.mcpPool.listToolsForServer(externalTarget.serverId);
        const descriptor = descriptors.find(
          (d) => d.rawName === externalTarget.rawToolName || d.name === targetName,
        );
        if (!descriptor) {
          throw new ToolAccessError(targetName, `Unknown tool: ${targetName}`);
        }
        effectiveReadOnly = descriptor.annotations.readOnlyHint === true;
      }

      if (!effectiveReadOnly) {
        return {
          result: errorResult(
            `Tool "${targetName}" is not read-only; please call hub_invoke_tool instead.`,
          ),
          ...(targetServerId ? { serverId: targetServerId } : {}),
        };
      }

      return this.executeUnderlyingTool(targetName, parsed.data.arguments, context);
    }

    if (name === 'hub_invoke_tool') {
      const parsed = invokeToolArgsSchema.safeParse(args ?? {});
      if (!parsed.success) return { result: errorResult(formatZodError(parsed.error)) };

      const targetName = parsed.data.toolName;
      if (META_TOOL_SET.has(targetName)) {
        throw new ToolAccessError(
          targetName,
          `Meta tool "${targetName}" cannot be invoked recursively`,
        );
      }

      return this.executeUnderlyingTool(targetName, parsed.data.arguments, context);
    }

    throw new ToolAccessError(name, `Unknown meta tool: ${name}`);
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    context: ToolExecutionContext = {},
  ): Promise<ToolCallResult> {
    const started = Date.now();
    const config = this.runtime.getConfig();
    const activeProfileName = this.resolveActiveProfileName(config, context.profileName);
    let resolvedServerId: string | undefined;

    try {
      let execution: { result: ToolCallResult; serverId?: string };
      if (config.exposeMode === 'meta') {
        if (!META_TOOL_SET.has(name)) {
          throw new ToolAccessError(
            name,
            `Hub is in exposeMode="meta"; call hub_discover_tools / hub_get_tool_schema / hub_invoke_readonly / hub_invoke_tool instead of "${name}"`,
          );
        }
        execution = await this.executeMetaTool(name, args, context);
      } else {
        if (META_TOOL_SET.has(name)) {
          throw new ToolAccessError(
            name,
            `Meta tool "${name}" is only available when exposeMode="meta"`,
          );
        }
        execution = await this.executeUnderlyingTool(name, args, context);
      }

      resolvedServerId = execution.serverId;
      const summary = summarizeResult(execution.result);
      const ok = execution.result.isError !== true;

      this.auditService?.record({
        level: ok ? 'info' : 'warn',
        event: 'tools/call',
        toolName: name,
        ...(resolvedServerId ? { serverId: resolvedServerId } : {}),
        profile: activeProfileName,
        ...(context.clientId ? { clientId: context.clientId } : {}),
        ...(context.ip ? { ip: context.ip } : {}),
        ok,
        durationMs: Date.now() - started,
        args,
        ...(summary.resultSummary ? { resultSummary: summary.resultSummary } : {}),
        ...(summary.error ? { error: summary.error } : {}),
      });

      return execution.result;
    } catch (error) {
      if (error instanceof ToolAccessError) {
        this.auditService?.record({
          level: 'warn',
          event: 'tools/call',
          toolName: name,
          ...(resolvedServerId ? { serverId: resolvedServerId } : {}),
          profile: activeProfileName,
          ...(context.clientId ? { clientId: context.clientId } : {}),
          ...(context.ip ? { ip: context.ip } : {}),
          ok: false,
          durationMs: Date.now() - started,
          args,
          error: error.message,
        });
        throw error;
      }

      const msg = redactText(error instanceof Error ? error.message : String(error));
      this.runtime.logger.error('tool execution threw unexpected error', {
        toolName: name,
        error: msg,
      });
      this.auditService?.record({
        level: 'error',
        event: 'tools/call',
        toolName: name,
        ...(resolvedServerId ? { serverId: resolvedServerId } : {}),
        profile: activeProfileName,
        ...(context.clientId ? { clientId: context.clientId } : {}),
        ...(context.ip ? { ip: context.ip } : {}),
        ok: false,
        durationMs: Date.now() - started,
        args,
        error: msg,
      });
      return errorResult(`Tool "${name}" failed: ${msg}`);
    }
  }

  buildInstructions(profileName?: string, skillIndexPrompt?: string): string {
    const config = this.runtime.getConfig();
    const profile = resolveProfile(config, profileName);
    const codingMode = resolveCodingMode(config, profileName);
    const activeProfileName = this.resolveActiveProfileName(config, profileName);

    const modeSection =
      codingMode === 'direct'
        ? [
            '## Coding Workflow (codingMode: direct)',
            '- Explore first using `workspace_list` (to inspect configured project roots), `fs_batch_read` (up to 10 snippets per call), and `fs_search` / `fs_list`.',
            '- Before editing files in a Git repo, create a safety snapshot via `git_checkpoint`.',
            '- Apply changes directly with `fs_edit` (supports multi-patch atomic `edits[]`) or `fs_write_new`, whether small or large.',
            '- Verify changes by running build/test commands with `exec_start` (and `exec_poll` / `exec_kill` for longer jobs).',
            '- Summarize your final changes with a ```diff block (or `git_diff` output) and attach the Diff review link if available.',
          ].join('\n')
        : [
            '## Coding Workflow (codingMode: handoff)',
            '- Inspect available projects via `workspace_list` and `fs_batch_read` / `fs_search`.',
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
      `Active Profile: ${activeProfileName} (codingMode=${codingMode}, exposeMode=${config.exposeMode}, readOnlyMode=${String(config.readOnlyMode)}, requireIsolatedBranch=${String(config.requireIsolatedBranch)})`,
      roots.length > 0
        ? roots.map((r) => `- ${r}`).join('\n')
        : '- (none configured; configure workspaceRoots in Admin console)',
      discoveredGuides.length > 0
        ? `Project instruction files found (read before editing):\n${discoveredGuides.map((g) => `- ${g}`).join('\n')}`
        : 'Project instruction files: none detected in configured workspaceRoots.',
    ].join('\n');

    const sections = ['# Super MCP Hub Remote Development Gateway'];

    if (config.readOnlyMode) {
      sections.push(
        [
          '## Safety Lock (readOnlyMode: ON)',
          '- The Hub is currently locked in **READ-ONLY** mode.',
          '- All write, edit, git-commit/rollback, shell execution, and non-read-only external tools are hard-blocked.',
          '- Limit yourself to read-only inspection and planning until the user unlocks write mode locally.',
        ].join('\n'),
      );
    }

    if (config.requireIsolatedBranch) {
      const prefixes =
        config.allowedWriteBranchPrefixes.length > 0
          ? config.allowedWriteBranchPrefixes.join(', ')
          : '(none)';
      sections.push(
        [
          '## Git Worktree / Branch Isolation (requireIsolatedBranch: ON)',
          `- Remote writes inside Git repositories are restricted to isolated branches matching prefixes: [${prefixes}].`,
          '- Do not edit or commit directly on main/master or local development branches.',
        ].join('\n'),
      );
    }

    sections.push(modeSection, workspaceSection);

    if (config.exposeMode === 'meta') {
      sections.push(
        [
          '## Meta Tool Routing (exposeMode: meta)',
          '- Use `hub_discover_tools` to search available tools (when <= 8 tools match, `inputSchema` is included inline so no extra schema round-trip is needed) and view `workspaceRoots`.',
          '- Use `hub_get_tool_schema` when you need the schema of a tool not inlined from a larger discovery list.',
          '- Prefer `hub_invoke_readonly` for all read-only tools (`readOnlyHint: true`, such as `workspace_list`, `fs_list`, `fs_read`, `fs_batch_read`, `fs_search`, `git_status`, `git_diff`, `skill_read`).',
          '- Use `hub_invoke_tool` for tools with side effects (such as `fs_edit`, `fs_write_new`, `git_checkpoint`, `git_commit`, `git_rollback`, `exec_start`, `exec_kill`).',
        ].join('\n'),
      );
    }

    const resolvedSkillPrompt =
      skillIndexPrompt !== undefined
        ? skillIndexPrompt
        : this.skillsService.buildSkillIndexPrompt(profile.enabledSkills);

    if (resolvedSkillPrompt.trim() !== '') {
      sections.push(resolvedSkillPrompt.trim());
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

  getSkillsService(): SkillsService {
    return this.skillsService;
  }

  getMcpPool(): McpPoolService {
    return this.mcpPool;
  }

  getAuditService(): AuditService | undefined {
    return this.auditService;
  }

  async dispose(): Promise<void> {
    await Promise.all([this.shellJobManager.dispose(), this.mcpPool.dispose()]);
  }
}
