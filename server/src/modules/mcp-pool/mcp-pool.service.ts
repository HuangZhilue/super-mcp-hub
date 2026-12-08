import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { AnnotationOverride, ExternalMcpConfig, HubConfig } from '../../core/config.store.js';
import { redactText, rootLogger, type Logger } from '../../core/logger.js';
import { createProcessReaper, killProcessTree } from '../../core/process.util.js';
import type { McpContentBlock, ToolAnnotations, ToolCallResult } from '../dev-tools/tool.util.js';

export const DEFAULT_MCP_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_MCP_REQUEST_TIMEOUT_MS = 60 * 1000;

export interface RawExternalTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export interface ExternalToolDescriptor {
  serverId: string;
  safeServerId: string;
  rawName: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
}

export interface McpServerStatus {
  serverId: string;
  safeServerId: string;
  transport: 'stdio' | 'http';
  enabled: boolean;
  connected: boolean;
  pid: number | null;
  inFlightCount: number;
  cachedToolCount: number;
  lastUsedAt: number | null;
  lastError: string | null;
}

export interface McpProbeResult {
  ok: boolean;
  serverId: string;
  transport: 'stdio' | 'http';
  toolCount: number;
  latencyMs: number;
  pid: number | null;
  error?: string;
}

export interface McpPoolOptions {
  getConfig: () => HubConfig;
  logger?: Logger;
  requestTimeoutMs?: number;
}

interface PooledConnection {
  serverId: string;
  transportType: 'stdio' | 'http';
  fingerprint: string;
  idleTimeoutMs: number;
  client: Client;
  transport: StdioClientTransport | StreamableHTTPClientTransport;
  pid: number | null;
  inFlightCount: number;
  lastUsedAt: number;
  idleTimer: NodeJS.Timeout | undefined;
  closing: boolean;
}

interface CachedServerTools {
  fingerprint: string;
  tools: RawExternalTool[];
  fetchedAt: number;
}

/**
 * Normalizes an arbitrary server ID into a safe MCP tool-name prefix containing
 * only `[a-zA-Z0-9_-]`.
 */
export function sanitizeServerId(serverId: string): string {
  const cleaned = serverId
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'mcp';
}

export function buildNamespacedToolName(serverId: string, rawToolName: string): string {
  return `${sanitizeServerId(serverId)}__${rawToolName}`;
}

export function parseNamespacedToolName(
  namespacedName: string,
): { safeServerId: string; rawToolName: string } | undefined {
  const sepIndex = namespacedName.indexOf('__');
  if (sepIndex <= 0) return undefined;
  const safeServerId = namespacedName.slice(0, sepIndex);
  const rawToolName = namespacedName.slice(sepIndex + 2);
  if (!safeServerId || !rawToolName) return undefined;
  return { safeServerId, rawToolName };
}

function computeConfigFingerprint(cfg: ExternalMcpConfig): string {
  return JSON.stringify({
    transport: cfg.transport,
    command: cfg.command ?? '',
    args: cfg.args ?? [],
    env: Object.entries(cfg.env ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    cwd: cfg.cwd ?? '',
    url: cfg.url ?? cfg.serverUrl ?? '',
    headers: Object.entries(cfg.headers ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    idleTimeoutMs: cfg.idleTimeoutMs ?? DEFAULT_MCP_IDLE_TIMEOUT_MS,
  });
}

function mergeAnnotations(
  rawTool: RawExternalTool,
  namespacedName: string,
  overrides: Record<string, AnnotationOverride> | undefined,
): ToolAnnotations {
  const rawOverride = overrides?.[rawTool.name];
  const fullOverride = overrides?.[namespacedName];
  const override: AnnotationOverride = {
    ...(rawOverride ?? {}),
    ...(fullOverride ?? {}),
  };

  const upstream = rawTool.annotations;
  const readOnlyHint = override.readOnlyHint ?? upstream?.readOnlyHint ?? false;
  const destructiveHint =
    override.destructiveHint ?? upstream?.destructiveHint ?? !readOnlyHint;
  const idempotentHint =
    override.idempotentHint ?? upstream?.idempotentHint ?? readOnlyHint;
  const openWorldHint = override.openWorldHint ?? upstream?.openWorldHint ?? true;

  return {
    ...(upstream?.title ? { title: upstream.title } : {}),
    readOnlyHint,
    destructiveHint,
    idempotentHint,
    openWorldHint,
  };
}

function mapUpstreamContentBlocks(rawResult: unknown): ToolCallResult {
  if (!rawResult || typeof rawResult !== 'object') {
    return { content: [{ type: 'text', text: String(rawResult ?? '') }] };
  }

  const record = rawResult as Record<string, unknown>;
  const isError = record.isError === true;

  if (!Array.isArray(record.content)) {
    if ('toolResult' in record) {
      return {
        content: [{ type: 'text', text: JSON.stringify(record.toolResult) }],
        ...(isError ? { isError: true } : {}),
      };
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(record) }],
      ...(isError ? { isError: true } : {}),
    };
  }

  const mapped: McpContentBlock[] = [];
  for (const item of record.content) {
    if (!item || typeof item !== 'object') continue;
    const block = item as Record<string, unknown>;

    if (block.type === 'text' && typeof block.text === 'string') {
      mapped.push({ type: 'text', text: block.text });
      continue;
    }

    if (
      block.type === 'image' &&
      typeof block.data === 'string' &&
      typeof block.mimeType === 'string'
    ) {
      mapped.push({ type: 'image', data: block.data, mimeType: block.mimeType });
      continue;
    }

    if (
      block.type === 'audio' &&
      typeof block.data === 'string' &&
      typeof block.mimeType === 'string'
    ) {
      mapped.push({ type: 'audio', data: block.data, mimeType: block.mimeType });
      continue;
    }

    if (block.type === 'resource' && block.resource && typeof block.resource === 'object') {
      const res = block.resource as Record<string, unknown>;
      if (typeof res.uri === 'string' && typeof res.text === 'string') {
        mapped.push({
          type: 'resource',
          resource: {
            uri: res.uri,
            text: res.text,
            ...(typeof res.mimeType === 'string' ? { mimeType: res.mimeType } : {}),
          },
        });
        continue;
      }
      if (typeof res.uri === 'string' && typeof res.blob === 'string') {
        mapped.push({
          type: 'resource',
          resource: {
            uri: res.uri,
            blob: res.blob,
            ...(typeof res.mimeType === 'string' ? { mimeType: res.mimeType } : {}),
          },
        });
        continue;
      }
    }

    mapped.push({ type: 'text', text: JSON.stringify(block) });
  }

  return {
    content: mapped.length > 0 ? mapped : [{ type: 'text', text: '' }],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * Lazy-loading connection pool for external `stdio` and Streamable `http`
 * MCP servers.
 *
 * Connections are created only on first tool discovery or call, reclaimed
 * automatically after `idleTimeoutMs`, and cleaned up on Windows using
 * `taskkill /T /F` via `killProcessTree` so child process trees never leak.
 */
export class McpPoolService {
  private readonly getConfig: () => HubConfig;
  private readonly logger: Logger;
  private readonly requestTimeoutMs: number;
  private readonly connections = new Map<string, PooledConnection>();
  private readonly connecting = new Map<string, Promise<PooledConnection>>();
  private readonly toolsCache = new Map<string, CachedServerTools>();
  private readonly lastErrors = new Map<string, string>();
  private readonly lastUsedTimestamps = new Map<string, number>();
  private readonly reaper = createProcessReaper();
  private disposed = false;

  constructor(options: McpPoolOptions) {
    this.getConfig = options.getConfig;
    this.logger = options.logger ?? rootLogger.child('mcp-pool');
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_MCP_REQUEST_TIMEOUT_MS;
  }

  private getServerConfig(serverId: string): ExternalMcpConfig {
    const config = this.getConfig();
    const cfg = config.externalMcps[serverId];
    if (!cfg) {
      throw new Error(`Unknown external MCP server: "${serverId}"`);
    }
    if (cfg.enabled === false) {
      throw new Error(`External MCP server "${serverId}" is disabled`);
    }
    return cfg;
  }

  private scheduleIdleTimer(serverId: string, conn: PooledConnection): void {
    if (conn.idleTimer) {
      clearTimeout(conn.idleTimer);
      conn.idleTimer = undefined;
    }
    if (conn.closing || this.disposed) return;

    const timeoutMs = conn.idleTimeoutMs;
    conn.idleTimer = setTimeout(() => {
      conn.idleTimer = undefined;
      if (conn.closing || this.connections.get(serverId) !== conn) return;
      if (conn.inFlightCount > 0) {
        this.scheduleIdleTimer(serverId, conn);
        return;
      }
      this.logger.info('reclaiming idle external MCP connection', {
        serverId,
        idleTimeoutMs: timeoutMs,
        pid: conn.pid,
      });
      void this.disconnectConnection(serverId, conn);
    }, timeoutMs);
    conn.idleTimer.unref?.();
  }

  private async disconnectConnection(serverId: string, conn: PooledConnection): Promise<void> {
    if (conn.closing) return;
    conn.closing = true;
    if (conn.idleTimer) {
      clearTimeout(conn.idleTimer);
      conn.idleTimer = undefined;
    }

    if (this.connections.get(serverId) === conn) {
      this.connections.delete(serverId);
    }

    const pid = conn.pid;
    if (pid !== null) {
      this.reaper.untrack(pid);
      try {
        await killProcessTree(pid);
      } catch (error) {
        this.logger.warn('failed to kill stdio MCP process tree', {
          serverId,
          pid,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    try {
      await conn.client.close();
    } catch {
      try {
        await conn.transport.close();
      } catch {
        /* ignore */
      }
    }
  }

  private async openConnection(serverId: string, cfg: ExternalMcpConfig): Promise<PooledConnection> {
    const fingerprint = computeConfigFingerprint(cfg);
    const idleTimeoutMs = cfg.idleTimeoutMs ?? DEFAULT_MCP_IDLE_TIMEOUT_MS;

    const client = new Client(
      { name: 'super-mcp-hub', version: '0.1.0' },
      { capabilities: {} },
    );

    let transport: StdioClientTransport | StreamableHTTPClientTransport;
    let stdioPid: number | null = null;

    if (cfg.transport === 'stdio') {
      if (!cfg.command) {
        throw new Error(`External stdio MCP "${serverId}" is missing "command"`);
      }

      const stdioTransport = new StdioClientTransport({
        command: cfg.command,
        args: cfg.args ?? [],
        env: {
          ...getDefaultEnvironment(),
          ...(cfg.env ?? {}),
        },
        ...(cfg.cwd ? { cwd: cfg.cwd } : {}),
        stderr: 'pipe',
      });

      stdioTransport.stderr?.on('data', (chunk: Buffer) => {
        const line = redactText(chunk.toString('utf8').trim());
        if (line) {
          this.logger.debug('external MCP stderr', { serverId, line });
        }
      });

      transport = stdioTransport;
    } else {
      const rawUrl = cfg.url ?? cfg.serverUrl;
      if (!rawUrl) {
        throw new Error(`External http MCP "${serverId}" is missing "url" or "serverUrl"`);
      }
      let targetUrl: URL;
      try {
        targetUrl = new URL(rawUrl);
      } catch {
        throw new Error(`External http MCP "${serverId}" has invalid URL: "${rawUrl}"`);
      }

      const headers = cfg.headers ?? {};
      transport = new StreamableHTTPClientTransport(
        targetUrl,
        Object.keys(headers).length > 0 ? { requestInit: { headers: { ...headers } } } : undefined,
      );
    }

    const now = Date.now();
    const conn: PooledConnection = {
      serverId,
      transportType: cfg.transport,
      fingerprint,
      idleTimeoutMs,
      client,
      transport,
      pid: null,
      inFlightCount: 0,
      lastUsedAt: now,
      idleTimer: undefined,
      closing: false,
    };

    transport.onerror = (error: Error) => {
      const msg = redactText(error.message);
      this.lastErrors.set(serverId, msg);
      this.logger.warn('external MCP transport error', { serverId, error: msg });
    };

    transport.onclose = () => {
      if (!conn.closing && this.connections.get(serverId) === conn) {
        this.connections.delete(serverId);
      }
      if (conn.idleTimer) {
        clearTimeout(conn.idleTimer);
        conn.idleTimer = undefined;
      }
      if (conn.pid !== null) {
        this.reaper.untrack(conn.pid);
      }
    };

    try {
      await client.connect(transport, { timeout: this.requestTimeoutMs });
      if (transport instanceof StdioClientTransport) {
        stdioPid = transport.pid;
        conn.pid = stdioPid;
        if (stdioPid !== null) {
          this.reaper.track(stdioPid);
        }
      }
      this.lastErrors.delete(serverId);
      this.lastUsedTimestamps.set(serverId, Date.now());
      this.connections.set(serverId, conn);
      this.scheduleIdleTimer(serverId, conn);
      this.logger.info('connected external MCP server', {
        serverId,
        transport: cfg.transport,
        pid: stdioPid,
      });
      return conn;
    } catch (error) {
      const msg = redactText(error instanceof Error ? error.message : String(error));
      this.lastErrors.set(serverId, msg);
      if (transport instanceof StdioClientTransport && transport.pid !== null) {
        this.reaper.untrack(transport.pid);
        await killProcessTree(transport.pid).catch(() => {});
      }
      await transport.close().catch(() => {});
      throw error;
    }
  }

  private async ensureConnected(serverId: string): Promise<PooledConnection> {
    if (this.disposed) {
      throw new Error('McpPoolService has been disposed');
    }

    const cfg = this.getServerConfig(serverId);
    const fingerprint = computeConfigFingerprint(cfg);

    const existing = this.connections.get(serverId);
    if (existing && !existing.closing) {
      if (existing.fingerprint === fingerprint) {
        existing.idleTimeoutMs = cfg.idleTimeoutMs ?? DEFAULT_MCP_IDLE_TIMEOUT_MS;
        existing.lastUsedAt = Date.now();
        this.lastUsedTimestamps.set(serverId, existing.lastUsedAt);
        this.scheduleIdleTimer(serverId, existing);
        return existing;
      }
      await this.disconnectConnection(serverId, existing);
    }

    const pending = this.connecting.get(serverId);
    if (pending) {
      return pending;
    }

    const connectPromise = this.openConnection(serverId, cfg).finally(() => {
      if (this.connecting.get(serverId) === connectPromise) {
        this.connecting.delete(serverId);
      }
    });
    this.connecting.set(serverId, connectPromise);
    return connectPromise;
  }

  private async fetchAllRawTools(conn: PooledConnection): Promise<RawExternalTool[]> {
    const collected: RawExternalTool[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < 50; page++) {
      const res = await conn.client.listTools(
        cursor ? { cursor } : undefined,
        { timeout: this.requestTimeoutMs },
      );
      for (const tool of res.tools) {
        collected.push({
          name: tool.name,
          description: tool.description ?? '',
          inputSchema: (tool.inputSchema as Record<string, unknown>) ?? {
            type: 'object',
            properties: {},
          },
          ...(tool.annotations ? { annotations: tool.annotations } : {}),
        });
      }
      if (!res.nextCursor) break;
      cursor = res.nextCursor;
    }

    return collected;
  }

  /**
   * Lists tools exposed by `serverId`, connecting lazily on first request and
   * applying `annotationOverrides` from `hub.config.json`.
   */
  async listToolsForServer(
    serverId: string,
    options: { forceRefresh?: boolean } = {},
  ): Promise<ExternalToolDescriptor[]> {
    const cfg = this.getServerConfig(serverId);
    const fingerprint = computeConfigFingerprint(cfg);
    const safeServerId = sanitizeServerId(serverId);

    const cached = this.toolsCache.get(serverId);
    let rawTools: RawExternalTool[];

    if (cached && cached.fingerprint === fingerprint && !options.forceRefresh) {
      rawTools = cached.tools;
    } else {
      const conn = await this.ensureConnected(serverId);
      conn.inFlightCount++;
      try {
        rawTools = await this.fetchAllRawTools(conn);
        this.toolsCache.set(serverId, {
          fingerprint,
          tools: rawTools,
          fetchedAt: Date.now(),
        });
      } catch (error) {
        const msg = redactText(error instanceof Error ? error.message : String(error));
        this.lastErrors.set(serverId, msg);
        throw error;
      } finally {
        conn.inFlightCount = Math.max(0, conn.inFlightCount - 1);
        conn.lastUsedAt = Date.now();
        this.lastUsedTimestamps.set(serverId, conn.lastUsedAt);
        this.scheduleIdleTimer(serverId, conn);
      }
    }

    return rawTools.map((raw) => {
      const namespacedName = buildNamespacedToolName(serverId, raw.name);
      return {
        serverId,
        safeServerId,
        rawName: raw.name,
        name: namespacedName,
        description: raw.description,
        inputSchema: raw.inputSchema,
        annotations: mergeAnnotations(raw, namespacedName, cfg.annotationOverrides),
      };
    });
  }

  /**
   * Invokes a tool on an external MCP server, lazily establishing the
   * connection when needed and forwarding text/image/audio/resource blocks.
   */
  async callServerTool(
    serverId: string,
    rawToolName: string,
    args: Record<string, unknown>,
  ): Promise<ToolCallResult> {
    this.getServerConfig(serverId);
    const conn = await this.ensureConnected(serverId);
    conn.inFlightCount++;
    try {
      const rawResult = await conn.client.callTool(
        { name: rawToolName, arguments: args },
        undefined,
        { timeout: this.requestTimeoutMs },
      );
      this.lastErrors.delete(serverId);
      return mapUpstreamContentBlocks(rawResult);
    } catch (error) {
      const msg = redactText(error instanceof Error ? error.message : String(error));
      this.lastErrors.set(serverId, msg);
      throw error;
    } finally {
      conn.inFlightCount = Math.max(0, conn.inFlightCount - 1);
      conn.lastUsedAt = Date.now();
      this.lastUsedTimestamps.set(serverId, conn.lastUsedAt);
      this.scheduleIdleTimer(serverId, conn);
    }
  }

  /** Probes a configured external MCP server by connecting and refreshing tools. */
  async probeServer(serverId: string): Promise<McpProbeResult> {
    const started = Date.now();
    const cfg = this.getConfig().externalMcps[serverId];
    if (!cfg) {
      return {
        ok: false,
        serverId,
        transport: 'stdio',
        toolCount: 0,
        latencyMs: Date.now() - started,
        pid: null,
        error: `Unknown external MCP server: "${serverId}"`,
      };
    }

    try {
      const tools = await this.listToolsForServer(serverId, { forceRefresh: true });
      const conn = this.connections.get(serverId);
      return {
        ok: true,
        serverId,
        transport: cfg.transport,
        toolCount: tools.length,
        latencyMs: Date.now() - started,
        pid: conn?.pid ?? null,
      };
    } catch (error) {
      return {
        ok: false,
        serverId,
        transport: cfg.transport,
        toolCount: 0,
        latencyMs: Date.now() - started,
        pid: this.connections.get(serverId)?.pid ?? null,
        error: redactText(error instanceof Error ? error.message : String(error)),
      };
    }
  }

  async disconnectServer(serverId: string): Promise<void> {
    const pending = this.connecting.get(serverId);
    if (pending) {
      try {
        const settled = await pending;
        await this.disconnectConnection(serverId, settled);
      } catch {
        /* ignore failed connect */
      }
    }
    const existing = this.connections.get(serverId);
    if (existing) {
      await this.disconnectConnection(serverId, existing);
    }
  }

  async restartServer(serverId: string): Promise<McpProbeResult> {
    this.toolsCache.delete(serverId);
    await this.disconnectServer(serverId);
    return this.probeServer(serverId);
  }

  isConnected(serverId: string): boolean {
    const conn = this.connections.get(serverId);
    return Boolean(conn && !conn.closing);
  }

  getServerStatus(serverId: string): McpServerStatus | undefined {
    const cfg = this.getConfig().externalMcps[serverId];
    if (!cfg) return undefined;
    const conn = this.connections.get(serverId);
    const cached = this.toolsCache.get(serverId);
    return {
      serverId,
      safeServerId: sanitizeServerId(serverId),
      transport: cfg.transport,
      enabled: cfg.enabled !== false,
      connected: Boolean(conn && !conn.closing),
      pid: conn?.pid ?? null,
      inFlightCount: conn?.inFlightCount ?? 0,
      cachedToolCount: cached?.tools.length ?? 0,
      lastUsedAt: conn?.lastUsedAt ?? this.lastUsedTimestamps.get(serverId) ?? null,
      lastError: this.lastErrors.get(serverId) ?? null,
    };
  }

  listStatuses(): McpServerStatus[] {
    const config = this.getConfig();
    return Object.keys(config.externalMcps)
      .map((id) => this.getServerStatus(id))
      .filter((item): item is McpServerStatus => item !== undefined);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    const serverIds = new Set<string>([
      ...this.connections.keys(),
      ...this.connecting.keys(),
    ]);
    await Promise.all([...serverIds].map((id) => this.disconnectServer(id)));
    this.toolsCache.clear();
    await this.reaper.killAll();
    this.reaper.dispose();
  }
}
