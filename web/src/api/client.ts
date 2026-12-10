/**
 * Admin API client.
 *
 * Every call goes to the loopback Admin app (3334 in production, the Vite dev
 * proxy in development) — the public Gateway port never serves these paths.
 */

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly payload: unknown;

  constructor(status: number, code: string, message: string, payload?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

type Json = Record<string, unknown>;

async function parseBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.slice(0, 500) };
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  headers.set('accept', 'application/json');

  const res = await fetch(path, { ...init, headers, credentials: 'omit' });
  const payload = await parseBody(res);
  if (!res.ok) {
    const body = (payload ?? {}) as Json;
    throw new ApiError(
      res.status,
      typeof body.error === 'string' ? body.error : 'request_failed',
      typeof body.message === 'string' ? body.message : `HTTP ${res.status}`,
      payload,
    );
  }
  return payload as T;
}

const json = (value: unknown): string => JSON.stringify(value ?? {});

/* -------------------------------------------------------------------------- */
/* Response shapes                                                            */
/* -------------------------------------------------------------------------- */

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

export interface ToolAnnotations {
  title?: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface CatalogTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
  category: 'builtin' | 'skill' | 'external';
  serverId?: string;
}

export interface SkillMetadata {
  id: string;
  name: string;
  description: string;
  tags: string[];
  kind: 'directory' | 'file';
  mainFilePath: string;
  skillRootDir?: string;
  assets: string[];
  registered?: boolean;
  enabled?: boolean;
  error?: string;
}

export interface ExternalMcpConfig {
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  serverUrl?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
  idleTimeoutMs?: number;
  annotationOverrides?: Record<string, Partial<Omit<ToolAnnotations, 'title'>>>;
  [key: string]: unknown;
}

export interface ProfileConfig {
  label: string;
  codingMode?: 'direct' | 'handoff';
  enabledBuiltinTools: string[];
  enabledMcpServers: Record<string, '*' | string[]>;
  enabledSkills: string[];
  [key: string]: unknown;
}

export interface HubConfigPayload {
  publicBaseUrl?: string;
  exposeMode: 'flat' | 'meta';
  codingMode: 'direct' | 'handoff';
  activeProfile: string;
  publicDiffReview: boolean;
  allowReviewActions: boolean;
  workspaceRoots: string[];
  protectedBranches: string[];
  blockedCommandPatterns: string[];
  customScanPaths: { scanDirs?: string[]; mcpConfigFiles: string[]; skillDirs: string[] };
  profiles: Record<string, ProfileConfig>;
  externalMcps: Record<string, ExternalMcpConfig>;
  skills: Record<string, { path: string; enabled?: boolean; description?: string }>;
}

export interface OverviewResponse {
  status: string;
  now: number;
  node: string;
  ports: { gateway: number; admin: number; publicUrl: string };
  config: {
    activeProfile: string;
    codingMode: 'direct' | 'handoff';
    effectiveCodingMode: 'direct' | 'handoff';
    exposeMode: 'flat' | 'meta';
    publicDiffReview: boolean;
    allowReviewActions: boolean;
    workspaceRoots: string[];
    profiles: string[];
  };
  counts: {
    exposedTools: number;
    builtinTools: number;
    externalTools: number;
    externalServers: number;
    activeMcpProcesses: number;
    connectedMcpServers: number;
    registeredSkills: number;
    enabledSkills: number;
    dcrClients: number;
    activeReviewLinks: number;
    suggestMetaMode: boolean;
  };
  today: { from: number; toolCalls: number; toolCallsOk: number };
  tables: Array<{ table: string; rows: number }>;
  mcpServers: McpServerStatus[];
  recentActivity: AuditLogEntry[];
}

export interface StatusResponse {
  now: number;
  node: string;
  nodeEnv: string;
  ports: {
    gateway: number;
    admin: number;
    gatewayStatus: number | null;
    adminStatus: number | null;
    publicUrl: string;
  };
  activeProfile: string;
  profiles: Array<{ name: string; label: string; codingMode: 'direct' | 'handoff' | null }>;
  codingMode: 'direct' | 'handoff';
  effectiveCodingMode: 'direct' | 'handoff';
  exposeMode: 'flat' | 'meta';
  today: { from: number; toolCalls: number };
  oauth: { hasStaticClient: boolean; dcrClients: number };
}

export interface DoctorCheck {
  id: string;
  name: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
  hint?: string;
}

export interface DoctorReport {
  overall: 'pass' | 'warn' | 'fail';
  checkedAt: number;
  durationMs: number;
  checks: DoctorCheck[];
  summary: { pass: number; warn: number; fail: number };
}

export interface AuditLogEntry {
  id?: number;
  ts: number;
  level: 'debug' | 'info' | 'warn' | 'error';
  event: string;
  toolName: string | null;
  serverId: string | null;
  profile: string | null;
  clientId: string | null;
  ip: string | null;
  ok: boolean;
  durationMs: number | null;
  argsRedacted: string | null;
  resultSummary: string | null;
  error: string | null;
}

export interface DiscoveryPlaceholder {
  raw: string;
  type: string;
  key: string;
  path: string;
}

export interface DiscoveredMcp {
  id: string;
  serverId: string;
  sourceApp: string;
  sourcePath: string;
  transport: 'stdio' | 'http';
  config: Record<string, unknown>;
  hasPlaceholders: boolean;
  placeholders: DiscoveryPlaceholder[];
  alreadyImported: boolean;
  sharedWith?: string[];
  parseError?: string;
}

export interface DiscoveredSkill {
  id: string;
  sourceApp: string;
  sourcePath: string;
  name: string;
  description: string;
  tags: string[];
  kind: 'mcp' | 'skill' | 'rule' | 'instructions';
  skillRootDir?: string;
  alreadyImported: boolean;
  sharedWith?: string[];
  parseError?: string;
}

export interface DiscoverySourceReport {
  path: string;
  sourceApp: string;
  status: 'parsed' | 'missing' | 'unreadable' | 'invalid';
  mcpCount: number;
  skillCount: number;
  error?: string;
}

export interface DiscoveryResult {
  mcps: DiscoveredMcp[];
  skills: DiscoveredSkill[];
  sources: DiscoverySourceReport[];
  errors: Array<{ path: string; message: string }>;
}

export interface ImportResult {
  importedMcps: string[];
  importedSkills: string[];
  skipped: Array<{ id: string; reason: string }>;
  unresolvedPlaceholders: DiscoveryPlaceholder[];
}

export interface ReviewDetail {
  token: string;
  source: 'fs_edit' | 'git_diff';
  createdAt: number;
  expiresAt: number;
  expired: boolean;
  repoPath: string | null;
  filePath: string | null;
  baseRef: string | null;
  headRef: string | null;
  diffText: string;
  meta: Record<string, unknown>;
  committedAt: number | null;
  rolledBackAt: number | null;
  canCommit: boolean;
  canRollback: boolean;
  links: { admin: string; public?: string };
}

export interface CatalogResponse {
  activeProfile: string;
  exposeMode: 'flat' | 'meta';
  codingMode: 'direct' | 'handoff';
  effectiveCodingMode: 'direct' | 'handoff';
  enabledBuiltinTools: string[];
  enabledMcpServers: Record<string, '*' | string[]>;
  enabledSkills: string[];
  tools: CatalogTool[];
  availableBuiltinTools: CatalogTool[];
  allSkills: SkillMetadata[];
  mcpServers: Array<ExternalMcpConfig & { serverId: string; status: McpServerStatus | null }>;
  skills: SkillMetadata[];
  registeredSkills: Array<{ id: string; path: string; enabled: boolean; description?: string }>;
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

export interface ProbeResult {
  ok: boolean;
  serverId: string;
  transport: 'stdio' | 'http';
  toolCount: number;
  latencyMs: number;
  pid: number | null;
  error?: string;
}

/* -------------------------------------------------------------------------- */
/* API surface                                                                */
/* -------------------------------------------------------------------------- */

export const api = {
  status: () => request<StatusResponse>('/api/admin/status'),
  overview: () => request<OverviewResponse>('/api/admin/overview'),
  doctor: () => request<DoctorReport>('/api/admin/doctor'),

  getConfig: () =>
    request<{ config: HubConfigPayload; configPath: string; mtimeMs: number | null }>(
      '/api/admin/config',
    ),

  updateSecurity: (patch: Record<string, unknown>) =>
    request<{ config: HubConfigPayload }>('/api/admin/config/security', {
      method: 'PUT',
      body: json(patch),
    }),

  setExposeMode: (exposeMode: 'flat' | 'meta') =>
    request<{ exposeMode: 'flat' | 'meta'; config: HubConfigPayload }>('/api/admin/expose-mode', {
      method: 'PUT',
      body: json({ exposeMode }),
    }),

  catalog: () => request<CatalogResponse>('/api/admin/catalog'),

  scan: (workspaceRoots?: string[]) =>
    request<DiscoveryResult>('/api/admin/scan', {
      method: 'POST',
      body: json(workspaceRoots ? { workspaceRoots } : {}),
    }),

  updateScanDirectories: (scanDirs: string[]) =>
    request<{ customScanPaths: HubConfigPayload['customScanPaths'] }>('/api/admin/scan/paths', {
      method: 'PUT',
      body: json({ scanDirs }),
    }),

  importItems: (payload: {
    mcps: DiscoveredMcp[];
    skills: DiscoveredSkill[];
    placeholders?: Record<string, string>;
    allowUnresolvedPlaceholders?: boolean;
    overwrite?: boolean;
  }) =>
    request<ImportResult>('/api/admin/scan/import', {
      method: 'POST',
      body: json(payload),
    }),

  probeMcp: (serverId: string) =>
    request<ProbeResult>(`/api/admin/mcps/${encodeURIComponent(serverId)}/probe`, {
      method: 'POST',
      body: '{}',
    }),

  restartMcp: (serverId: string) =>
    request<ProbeResult>(`/api/admin/mcps/${encodeURIComponent(serverId)}/restart`, {
      method: 'POST',
      body: '{}',
    }),

  mcpTools: (serverId: string, refresh = false) =>
    request<{
      serverId: string;
      whitelist: '*' | string[] | null;
      annotationOverrides: Record<string, Partial<Omit<ToolAnnotations, 'title'>>>;
      tools: ExternalToolDescriptor[];
    }>(`/api/admin/mcps/${encodeURIComponent(serverId)}/tools${refresh ? '?refresh=true' : ''}`),

  setAnnotations: (
    serverId: string,
    toolName: string,
    annotations: Partial<Omit<ToolAnnotations, 'title'>>,
  ) =>
    request<{ serverId: string; toolName: string; annotations: Record<string, unknown> }>(
      `/api/admin/mcps/${encodeURIComponent(serverId)}/annotations`,
      { method: 'PUT', body: json({ toolName, annotations }) },
    ),

  saveProfile: (name: string, patch: Record<string, unknown>) =>
    request<{ name: string; profile: ProfileConfig; config: HubConfigPayload }>(
      `/api/admin/profiles/${encodeURIComponent(name)}`,
      { method: 'PUT', body: json(patch) },
    ),

  deleteProfile: (name: string) =>
    request<{ deleted: string; config: HubConfigPayload }>(
      `/api/admin/profiles/${encodeURIComponent(name)}`,
      { method: 'DELETE' },
    ),

  activateProfile: (name: string) =>
    request<{ activeProfile: string; config: HubConfigPayload }>('/api/admin/profiles/activate', {
      method: 'POST',
      body: json({ name }),
    }),

  logs: (params: { limit?: number; offset?: number; toolName?: string; event?: string } = {}) => {
    const search = new URLSearchParams();
    if (params.limit !== undefined) search.set('limit', String(params.limit));
    if (params.offset !== undefined) search.set('offset', String(params.offset));
    if (params.toolName) search.set('toolName', params.toolName);
    if (params.event) search.set('event', params.event);
    const qs = search.toString();
    return request<{ entries: AuditLogEntry[]; limit: number; offset: number }>(
      `/api/admin/logs${qs ? `?${qs}` : ''}`,
    );
  },

  logsStreamUrl: () => '/api/admin/logs/stream',

  pickWorkspaceDirectory: () =>
    request<{ path: string | null }>('/api/admin/workspace/pick', {
      method: 'POST',
      body: json({ purpose: 'workspace' }),
    }),

  pickScanDirectory: () =>
    request<{ path: string | null }>('/api/admin/workspace/pick', {
      method: 'POST',
      body: json({ purpose: 'scan' }),
    }),

  revokeAll: (clearDcrClients: boolean) =>
    request<{
      revokedTokens: number;
      deletedAuthCodes: number;
      deletedDcrClients: number;
    }>('/api/admin/oauth/revoke-all', {
      method: 'POST',
      body: json({ clearDcrClients }),
    }),

  /* --- Diff review (loopback: no password re-confirmation) ---------------- */

  getReview: (token: string) =>
    request<ReviewDetail>(`/api/review/${encodeURIComponent(token)}`),

  commitReview: (token: string, message: string, masterPassword?: string) =>
    request<{ detail: ReviewDetail; commit: { sha: string; branch: string; message: string } }>(
      `/api/review/${encodeURIComponent(token)}/commit`,
      {
        method: 'POST',
        body: json({ message }),
        headers: masterPassword ? { 'x-hub-master-password': masterPassword } : {},
      },
    ),

  rollbackReview: (token: string, masterPassword?: string) =>
    request<{ detail: ReviewDetail; restored: string }>(
      `/api/review/${encodeURIComponent(token)}/rollback`,
      {
        method: 'POST',
        body: '{}',
        headers: masterPassword ? { 'x-hub-master-password': masterPassword } : {},
      },
    ),
};

export function describeError(error: unknown): string {
  if (error instanceof ApiError) return `${error.message} (${error.code})`;
  if (error instanceof Error) return error.message;
  return String(error);
}