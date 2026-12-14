/**
 * Phase 5 — local Admin REST API (port 3334 only).
 *
 * This router must never be mounted on the Gateway (3333): it exposes full
 * configuration mutation, MCP process control and audit streaming. The Gateway
 * isolation guard in `index.ts` rejects `/api/admin/*` before routing.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import type { AuditLogEntry, AuditService } from '../../core/audit.service.js';
import {
  annotationOverrideSchema,
  codingModeSchema,
  exposeModeSchema,
    frpcLogSchema,
    frpcTlsSchema,
    frpcTransportSchema,
    hubConfigSchema,
  profileSchema,
  type ConfigStore,
  type HubConfig,
} from '../../core/config.store.js';
import type { HubDatabase } from '../../core/db.js';
import type { HubEnv } from '../../core/env.js';
import { redactText, rootLogger, type Logger } from '../../core/logger.js';
import {
  createGitWorktree,
  getGitWorktreeDiff,
  listGitWorktrees,
  mergeWorktreeBranch,
  rollbackWorktree,
} from '../dev-tools/git.tools.js';
import { assertInWorkspace } from '../dev-tools/workspace.guard.js';
import { DoctorService, type DoctorProbe } from '../doctor/doctor.service.js';
import { resolveProxy, validateProxyTargets } from '../frpc/frpc.config.js';
import type { FrpcSupervisor } from '../frpc/frpc.supervisor.js';
import type { FrpcVendorService } from '../frpc/frpc.vendor.js';
import type { ToolRegistryService } from '../gateway/tool-registry.service.js';
import type { McpPoolService } from '../mcp-pool/mcp-pool.service.js';
import type { OAuthStore } from '../oauth/oauth.store.js';
import type { ReviewService } from '../review/review.service.js';
import type { DiscoveryService } from '../scanner/discovery.service.js';
import type { DiscoveredMcp, DiscoveredSkill } from '../scanner/scanner.types.js';
import type { SkillsService } from '../skills/skills.service.js';

export interface AdminRouterOptions {
  env: HubEnv;
  getConfig: () => HubConfig;
  configStore: ConfigStore;
  db: HubDatabase;
  oauthStore: OAuthStore;
  auditService: AuditService;
  toolRegistry: ToolRegistryService;
  mcpPool: McpPoolService;
  skillsService: SkillsService;
  discoveryService?: DiscoveryService;
  reviewService?: ReviewService;
    /** Built-in FRPC supervisor — the only component allowed to spawn `frpc`. */
    frpcSupervisor?: FrpcSupervisor;
    /** Manages the bundled frpc binaries (self-check + on-demand download). */
    frpcVendor?: FrpcVendorService;
  /** Runs `npm run dev` (or another launcher) and restarts the process. */
  restartProcess?: () => void;
  doctorProbe?: DoctorProbe;
  skipDoctorNetwork?: boolean;
  /** Loopback health probe override (tests inject deterministic lamp values). */
  statusProbe?: (url: string) => Promise<number | null>;
  /** Opens the native folder picker for workspace roots or custom scan directories. */
  pickWorkspaceDirectory?: (purpose?: 'workspace' | 'scan') => Promise<string | null>;
  logger?: Logger;
  now?: () => number;
}

const securityUpdateSchema = z
  .object({
    codingMode: codingModeSchema.optional(),
    readOnlyMode: z.boolean().optional(),
    requireIsolatedBranch: z.boolean().optional(),
    allowedWriteBranchPrefixes: z.array(z.string().min(1)).optional(),
    workspaceRoots: z.array(z.string().min(1)).optional(),
    protectedBranches: z.array(z.string().min(1)).optional(),
    blockedCommandPatterns: z.array(z.string()).optional(),
    publicDiffReview: z.boolean().optional(),
    allowReviewActions: z.boolean().optional(),
    exposeMode: exposeModeSchema.optional(),
    publicBaseUrl: z.string().url().optional(),
  })
  .strict();

const readOnlyModeBodySchema = z
  .object({
    readOnlyMode: z.boolean(),
  })
  .strict();

const adminGitWorktreeCreateSchema = z
  .object({
    repoPath: z.string().min(1),
    branchName: z.string().min(1).max(120),
    worktreePath: z.string().min(1).optional(),
    baseRef: z.string().min(1).max(120).optional(),
  })
  .strict();

const adminGitMergeSchema = z
  .object({
    repoPath: z.string().min(1),
    sourceBranch: z.string().min(1).max(120),
    noFf: z.boolean().optional(),
    message: z.string().min(1).max(500).optional(),
  })
  .strict();

const adminGitRollbackSchema = z
  .object({
    repoPath: z.string().min(1),
    targetRef: z.string().min(1).max(120).optional(),
    cleanUntracked: z.boolean().optional(),
  })
  .strict();

const profileUpdateSchema = profileSchema
  .partial()
  .extend({
    renameTo: z.string().min(1).max(64).optional(),
    /** `null` explicitly clears a profile-level codingMode override (inherit global). */
    codingMode: codingModeSchema.nullable().optional(),
  })
  .passthrough();

const activateSchema = z.object({ name: z.string().min(1) });

const exposeModeSchemaBody = z.object({ exposeMode: exposeModeSchema });

const scanSchema = z.object({
  workspaceRoots: z.array(z.string()).optional(),
});

const scanPathsSchema = z
  .object({
    scanDirs: z.array(z.string().min(1)).max(100),
  })
  .strict();
const folderPickerSchema = z.object({ purpose: z.enum(['workspace', 'scan']).optional() }).strict();

const importSchema = z.object({
  mcps: z.array(z.record(z.unknown())).default([]),
  skills: z.array(z.record(z.unknown())).default([]),
  placeholders: z.record(z.string()).optional(),
  allowUnresolvedPlaceholders: z.boolean().optional(),
  overwrite: z.boolean().optional(),
});

const annotationsSchema = z.object({
  toolName: z.string().min(1),
  annotations: annotationOverrideSchema,
});

const revokeSchema = z.object({
  clearDcrClients: z.boolean().optional(),
});

const frpcSettingsSchema = z
  .object({
    enabled: z.boolean().optional(),
    binaryPath: z.string().optional(),
    serverAddr: z.string().optional(),
    serverPort: z.number().int().min(0).max(65535).optional(),
    user: z.string().optional(),
    dnsServer: z.string().optional(),
    udpPacketSize: z.number().int().min(0).max(65535).optional(),
    configPath: z.string().optional(),
    autoRestart: z.boolean().optional(),
    strictConfig: z.boolean().optional(),
    auth: z
      .object({
        method: z.enum(['token', 'oidc']).optional(),
        tokenEnv: z.string().optional(),
        additionalScopes: z.array(z.enum(['HeartBeats', 'NewWorkConns'])).optional(),
        oidc: z
          .object({
            clientID: z.string().optional(),
            clientSecretEnv: z.string().optional(),
            audience: z.string().optional(),
            tokenEndpointURL: z.string().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    transport: frpcTransportSchema.partial().optional(),
    tls: frpcTlsSchema.partial().optional(),
    log: frpcLogSchema.partial().optional(),
  })
  .strict();

const frpcProxyBodySchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9_-]+$/, 'proxy name may only contain letters, digits, "_" and "-"'),
    type: z.enum(['tcp', 'udp', 'http', 'https', 'stcp', 'sudp']).optional(),
    localIP: z.string().min(1).optional(),
    localPort: z.number().int().min(1).max(65535).nullable().optional(),
    remotePort: z.number().int().min(1).max(65535).nullable().optional(),
    customDomains: z.array(z.string().min(1)).optional(),
    subdomain: z.string().min(1).nullable().optional(),
    secretKey: z.string().min(1).nullable().optional(),
    enabled: z.boolean().optional(),
        // http / https
        locations: z.array(z.string().min(1)).optional(),
        hostHeaderRewrite: z.string().optional(),
        httpUser: z.string().optional(),
        /** `.env` variable name — the password itself is never accepted here. */
        httpPasswordEnv: z.string().optional(),
        requestHeaders: z.record(z.string()).optional(),
        responseHeaders: z.record(z.string()).optional(),
        // per-proxy transport
        bandwidthLimit: z.string().optional(),
        bandwidthLimitMode: z.enum(['client', 'server']).nullable().optional(),
        useEncryption: z.boolean().optional(),
        useCompression: z.boolean().optional(),
        proxyProtocolVersion: z.enum(['', 'v1', 'v2']).optional(),
  })
  .strict();

const frpcProxiesSchema = z.object({ proxies: z.array(frpcProxyBodySchema).max(50) }).strict();

type FrpcProxyBody = z.infer<typeof frpcProxyBodySchema>;

/** Applies a proxy patch while translating `null` into "remove the key". */
function mergeFrpcProxy(existing: HubConfig['frpc']['proxies'][number] | undefined, body: FrpcProxyBody) {
  const merged = {
    ...(existing ?? {}),
    ...body,
  } as Record<string, unknown>;
  // Optional scalar fields: `null` (or absent) means "use the schema default".
  for (const key of [
    'localPort',
    'remotePort',
    'subdomain',
    'secretKey',
    'bandwidthLimitMode',
  ]) {
    if (merged[key] === null || merged[key] === undefined) delete merged[key];
  }
  if (body.enabled === undefined && existing?.enabled === undefined) delete merged.enabled;
  return merged;
}

function sendError(res: Response, status: number, error: string, message: string, extra?: unknown): void {
  res.status(status).json({ error, message, ...(extra !== undefined ? { extra } : {}) });
}

function asyncHandler(
  fn: (req: Request, res: Response) => Promise<void> | void,
): (req: Request, res: Response) => void {
  return (req, res) => {
    void Promise.resolve(fn(req, res)).catch((error: unknown) => {
      if (res.headersSent) return;
      const status =
        typeof error === 'object' &&
        error !== null &&
        'status' in error &&
        typeof (error as { status?: unknown }).status === 'number'
          ? (error as { status: number }).status
          : 500;
      const code = status === 409 ? 'conflict' : status === 404 ? 'not_found' : 'internal_error';
      sendError(res, status, code, redactText(error instanceof Error ? error.message : String(error)));
    });
  };
}

function todayStart(now: number): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function pickWorkspaceDirectory(purpose: 'workspace' | 'scan' = 'workspace'): Promise<string | null> {
  if (process.platform !== 'win32') {
    return Promise.reject(new Error('The native workspace folder picker is only available on Windows'));
  }

  const script = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '$owner = New-Object System.Windows.Forms.Form',
    '$owner.TopMost = $true',
    '$owner.ShowInTaskbar = $false',
    '$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None',
    '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
    '$owner.Size = New-Object System.Drawing.Size(1, 1)',
    '$owner.Opacity = 0',
    '$owner.Show()',
    '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
    `$dialog.Description = '${purpose === 'scan' ? '请选择要加入扫描列表的文件夹' : '请选择要加入白名单的工作区目录'}'`,
    '$dialog.ShowNewFolderButton = $false',
    'try {',
    '  if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {',
    '    [Console]::Out.WriteLine($dialog.SelectedPath)',
    '  }',
    '} finally { $dialog.Dispose(); $owner.Dispose() }',
  ].join('\r\n');
  const executable = path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const encodedScript = Buffer.from(script, 'utf16le').toString('base64');

  return new Promise((resolve, reject) => {
    const child = spawn(
      executable,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encodedScript],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) {
        const detail = Buffer.concat(stderr).toString('utf8').trim();
        reject(new Error(detail || `Folder picker exited with code ${String(code)}`));
        return;
      }
      resolve(Buffer.concat(stdout).toString('utf8').trim() || null);
    });
  });
}

/** Bounded loopback health probe used by the console status lamps. */
async function probeLoopbackHealth(url: string, timeoutMs = 1_500): Promise<number | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { accept: 'application/json' } });
    // Drain so the socket is released for keep-alive reuse.
    await res.arrayBuffer().catch(() => undefined);
    return res.status;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function createAdminRouter(options: AdminRouterOptions): Router {
  const router = Router();
  const logger = options.logger ?? rootLogger.child('admin-api');
  const now = options.now ?? (() => Date.now());
  const config = (): HubConfig => options.getConfig();

  /* ------------------------------------------------------------------------ */
  /* Overview + doctor                                                        */
  /* ------------------------------------------------------------------------ */

  router.get(
    '/overview',
    asyncHandler(async (_req, res) => {
      const cfg = config();
      const catalog = await options.toolRegistry.resolveEnabledCatalog();
      const profile = cfg.profiles[cfg.activeProfile];
      const statuses = options.mcpPool.listStatuses();
      const today = todayStart(now());
      const calls = options.db.get<{ total: number; ok: number }>(
        `SELECT COUNT(*) AS total, COALESCE(SUM(ok), 0) AS ok
         FROM audit_logs WHERE ts >= ? AND event = 'tools/call'`,
        [today],
      );
      const recent = options.auditService.listRecent({ limit: 8 });

      res.status(200).json({
        status: 'ok',
        now: now(),
        node: process.version,
        ports: {
          gateway: options.env.gatewayPort,
          admin: options.env.adminPort,
          publicUrl: options.env.hubPublicUrl,
        },
        config: {
          activeProfile: cfg.activeProfile,
          codingMode: cfg.codingMode,
          effectiveCodingMode: profile?.codingMode ?? cfg.codingMode,
          exposeMode: cfg.exposeMode,
          readOnlyMode: cfg.readOnlyMode,
          requireIsolatedBranch: cfg.requireIsolatedBranch,
          allowedWriteBranchPrefixes: cfg.allowedWriteBranchPrefixes,
          publicDiffReview: cfg.publicDiffReview,
          allowReviewActions: cfg.allowReviewActions,
          workspaceRoots: cfg.workspaceRoots,
          profiles: Object.keys(cfg.profiles),
        },
        counts: {
          exposedTools: catalog.length,
          builtinTools: catalog.filter((t) => t.category === 'builtin' || t.category === 'skill').length,
          externalTools: catalog.filter((t) => t.category === 'external').length,
          externalServers: Object.keys(cfg.externalMcps).length,
          activeMcpProcesses: statuses.filter((s) => s.connected && s.pid !== null).length,
          connectedMcpServers: statuses.filter((s) => s.connected).length,
          registeredSkills: Object.keys(cfg.skills).length,
          enabledSkills: profile?.enabledSkills.length ?? 0,
          dcrClients: options.oauthStore.listDcrClients().length,
          activeReviewLinks: options.reviewService?.countActive() ?? 0,
          suggestMetaMode: catalog.length > 25 && cfg.exposeMode === 'flat',
        },
        today: {
          from: today,
          toolCalls: Number(calls?.total ?? 0),
          toolCallsOk: Number(calls?.ok ?? 0),
        },
        tables: options.db.stats(),
        mcpServers: statuses,
        recentActivity: recent,
      });
    }),
  );

  router.get(
    '/doctor',
    asyncHandler(async (_req, res) => {
      const doctor = new DoctorService({
        env: options.env,
        getConfig: config,
        db: options.db,
        mcpPool: options.mcpPool,
                ...(options.frpcSupervisor ? { frpcSupervisor: options.frpcSupervisor } : {}),
        logger: logger.child('doctor'),
        now,
        ...(options.doctorProbe ? { probe: options.doctorProbe } : {}),
        ...(options.skipDoctorNetwork !== undefined ? { skipNetwork: options.skipDoctorNetwork } : {}),
      });
      const report = await doctor.run();
      res.status(200).json(report);
    }),
  );

        /**
         * Live topology snapshot for the console header (status lamps, profile quick
         * switch, coding-mode badge). Every listener is probed from the loopback so
         * an FRP/Nginx misfire shows up as `down` instead of a false green.
         */
        router.get(
          '/status',
          asyncHandler(async (_req, res) => {
            const cfg = config();
            const profile = cfg.profiles[cfg.activeProfile];
            const lamp = options.statusProbe ?? ((url: string) => probeLoopbackHealth(url));
            const [gatewayStatus, adminStatus] = await Promise.all([
              lamp(`http://127.0.0.1:${options.env.gatewayPort}/health`),
              lamp(`http://127.0.0.1:${options.env.adminPort}/health`),
            ]);
            const today = todayStart(now());
            const calls = options.db.get<{ total: number }>(
              `SELECT COUNT(*) AS total FROM audit_logs WHERE ts >= ? AND event = 'tools/call'`,
              [today],
            );
            res.status(200).json({
              now: now(),
              node: process.version,
              nodeEnv: options.env.nodeEnv,
              ports: {
                gateway: options.env.gatewayPort,
                admin: options.env.adminPort,
                gatewayStatus,
                adminStatus,
                publicUrl: options.env.hubPublicUrl,
              },
              activeProfile: cfg.activeProfile,
              profiles: Object.entries(cfg.profiles).map(([name, item]) => ({
                name,
                label: item.label || name,
                codingMode: item.codingMode ?? null,
              })),
              codingMode: cfg.codingMode,
              effectiveCodingMode: profile?.codingMode ?? cfg.codingMode,
              exposeMode: cfg.exposeMode,
              readOnlyMode: cfg.readOnlyMode,
              requireIsolatedBranch: cfg.requireIsolatedBranch,
              allowedWriteBranchPrefixes: cfg.allowedWriteBranchPrefixes,
              today: { from: today, toolCalls: Number(calls?.total ?? 0) },
              oauth: {
                hasStaticClient: Boolean(options.env.oauthClientId),
                dcrClients: options.oauthStore.listDcrClients().length,
              },
            });
          }),
        );

  /* ------------------------------------------------------------------------ */
  /* Config                                                                   */
  /* ------------------------------------------------------------------------ */

  router.get('/config', (_req: Request, res: Response) => {
    res.status(200).json({
      config: config(),
      configPath: options.configStore.configPath,
      mtimeMs: options.configStore.mtimeMs() ?? null,
      env: {
        hubPublicUrl: options.env.hubPublicUrl,
        gatewayPort: options.env.gatewayPort,
        adminPort: options.env.adminPort,
        nodeEnv: options.env.nodeEnv,
        hasStaticClient: Boolean(options.env.oauthClientId),
        hasMasterPassword: Boolean(options.env.hubMasterPassword),
      },
    });
  });

  router.post(
    '/workspace/pick',
    asyncHandler(async (_req, res) => {
      if (!options.pickWorkspaceDirectory && process.platform !== 'win32') {
        sendError(res, 501, 'picker_unavailable', 'The native workspace folder picker is only available on Windows');
        return;
      }
      const body = folderPickerSchema.safeParse(_req.body ?? {});
      if (!body.success) {
        sendError(res, 400, 'invalid_body', 'purpose must be "workspace" or "scan"');
        return;
      }
      const selectedPath = await (options.pickWorkspaceDirectory ?? pickWorkspaceDirectory)(body.data.purpose);
      res.status(200).json({ path: selectedPath });
    }),
  );

  router.put(
    '/scan/paths',
    asyncHandler(async (req, res) => {
      const parsed = scanPathsSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`);
        sendError(res, 400, 'invalid_body', issues.join('; '));
        return;
      }
      const scanDirs = [...new Set(parsed.data.scanDirs.map((dir) => path.resolve(dir)))];
      const next = await options.configStore.update((draft) => {
        draft.customScanPaths.scanDirs = scanDirs;
        return draft;
      });
      logger.info('custom scan directories updated', { count: scanDirs.length });
      res.status(200).json({ customScanPaths: next.customScanPaths });
    }),
  );

  router.put(
    '/config/security',
    asyncHandler(async (req, res) => {
      const parsed = securityUpdateSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`);
        sendError(res, 400, 'invalid_body', issues.join('; '));
        return;
      }
      const patch = parsed.data;
            const previousCodingMode = config().codingMode;
      const next = await options.configStore.update((draft) => {
              if (patch.codingMode !== undefined) {
                draft.codingMode = patch.codingMode;
                // The global switch is meant to be global. A profile-level override that
                // only repeats the *previous* global value carries no intent, so it is
                // dropped to let the new global value take effect; genuine overrides
                // (values differing from the previous global) are preserved.
                if (patch.codingMode !== previousCodingMode) {
                  for (const profile of Object.values(draft.profiles)) {
                    if (profile.codingMode === previousCodingMode) delete profile.codingMode;
                  }
                }
              }
        if (patch.exposeMode !== undefined) draft.exposeMode = patch.exposeMode;
        if (patch.readOnlyMode !== undefined) draft.readOnlyMode = patch.readOnlyMode;
        if (patch.requireIsolatedBranch !== undefined) {
          draft.requireIsolatedBranch = patch.requireIsolatedBranch;
        }
        if (patch.allowedWriteBranchPrefixes !== undefined) {
          draft.allowedWriteBranchPrefixes = [...patch.allowedWriteBranchPrefixes];
        }
        if (patch.workspaceRoots !== undefined) draft.workspaceRoots = [...patch.workspaceRoots];
        if (patch.protectedBranches !== undefined) draft.protectedBranches = [...patch.protectedBranches];
        if (patch.blockedCommandPatterns !== undefined) {
          draft.blockedCommandPatterns = [...patch.blockedCommandPatterns];
        }
        if (patch.publicDiffReview !== undefined) draft.publicDiffReview = patch.publicDiffReview;
        if (patch.allowReviewActions !== undefined) draft.allowReviewActions = patch.allowReviewActions;
        if (patch.publicBaseUrl !== undefined) draft.publicBaseUrl = patch.publicBaseUrl;
        return draft;
      });
      logger.info('security config updated', { keys: Object.keys(patch) });
      res.status(200).json({ config: next });
    }),
  );

  router.put(
    '/read-only',
    asyncHandler(async (req, res) => {
      const parsed = readOnlyModeBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`);
        sendError(res, 400, 'invalid_body', issues.join('; '));
        return;
      }
      const next = await options.configStore.update((draft) => {
        draft.readOnlyMode = parsed.data.readOnlyMode;
        return draft;
      });
      logger.info('readOnlyMode updated', { readOnlyMode: next.readOnlyMode });
      res.status(200).json({ readOnlyMode: next.readOnlyMode, config: next });
    }),
  );

  /* ------------------------------------------------------------------------ */
  /* Local Git Worktree Handoff API (3334 loopback only)                      */
  /* ------------------------------------------------------------------------ */

  const guardAdminRepoPath = (targetPath: string): string => {
    const cfg = config();
    return assertInWorkspace(targetPath, cfg.workspaceRoots, {
      configPath: options.env.configPath,
      dataDir: options.env.dataDir,
    });
  };

  router.get(
    '/git/worktrees',
    asyncHandler(async (req, res) => {
      const repoPath = typeof req.query.repoPath === 'string' ? req.query.repoPath.trim() : '';
      if (!repoPath) {
        sendError(res, 400, 'invalid_query', 'query parameter "repoPath" is required');
        return;
      }
      let realRepo: string;
      try {
        realRepo = guardAdminRepoPath(repoPath);
      } catch (error) {
        sendError(res, 403, 'outside_workspace', error instanceof Error ? error.message : String(error));
        return;
      }
      const worktrees = await listGitWorktrees(realRepo);
      res.status(200).json({ repoPath: realRepo, worktrees });
    }),
  );

  router.post(
    '/git/worktrees',
    asyncHandler(async (req, res) => {
      const parsed = adminGitWorktreeCreateSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`);
        sendError(res, 400, 'invalid_body', issues.join('; '));
        return;
      }
      const { repoPath, branchName, baseRef } = parsed.data;
      let realRepo: string;
      let targetWorktreePath: string;
      try {
        realRepo = guardAdminRepoPath(repoPath);
        const defaultSlug = branchName.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'worktree';
        const candidatePath = parsed.data.worktreePath
          ? parsed.data.worktreePath
          : path.join(realRepo, '.worktrees', defaultSlug);
        targetWorktreePath = guardAdminRepoPath(candidatePath);
      } catch (error) {
        sendError(res, 403, 'outside_workspace', error instanceof Error ? error.message : String(error));
        return;
      }
      const worktree = await createGitWorktree(realRepo, branchName, targetWorktreePath, baseRef);
      logger.info('git worktree created', { repoPath: realRepo, branchName, worktreePath: worktree.path });
      res.status(201).json({ worktree });
    }),
  );

  router.get(
    '/git/diff',
    asyncHandler(async (req, res) => {
      const repoPath = typeof req.query.repoPath === 'string' ? req.query.repoPath.trim() : '';
      if (!repoPath) {
        sendError(res, 400, 'invalid_query', 'query parameter "repoPath" is required');
        return;
      }
      const staged = req.query.staged === 'true' || req.query.staged === '1';
      const filePath = typeof req.query.filePath === 'string' && req.query.filePath.trim()
        ? req.query.filePath.trim()
        : undefined;
      let realRepo: string;
      try {
        realRepo = guardAdminRepoPath(repoPath);
      } catch (error) {
        sendError(res, 403, 'outside_workspace', error instanceof Error ? error.message : String(error));
        return;
      }
      const snapshot = await getGitWorktreeDiff(realRepo, {
        staged,
        ...(filePath ? { filePath } : {}),
      });
      res.status(200).json({ repoPath: realRepo, ...snapshot });
    }),
  );

  router.post(
    '/git/merge',
    asyncHandler(async (req, res) => {
      const parsed = adminGitMergeSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`);
        sendError(res, 400, 'invalid_body', issues.join('; '));
        return;
      }
      let realRepo: string;
      try {
        realRepo = guardAdminRepoPath(parsed.data.repoPath);
      } catch (error) {
        sendError(res, 403, 'outside_workspace', error instanceof Error ? error.message : String(error));
        return;
      }
      const result = await mergeWorktreeBranch(realRepo, parsed.data.sourceBranch, {
        ...(parsed.data.noFf !== undefined ? { noFf: parsed.data.noFf } : {}),
        ...(parsed.data.message !== undefined ? { message: parsed.data.message } : {}),
      });
      logger.info('git branch merged via admin api', {
        repoPath: realRepo,
        sourceBranch: parsed.data.sourceBranch,
        currentBranch: result.currentBranch,
      });
      res.status(200).json({ repoPath: realRepo, ...result });
    }),
  );

  router.post(
    '/git/rollback',
    asyncHandler(async (req, res) => {
      const parsed = adminGitRollbackSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`);
        sendError(res, 400, 'invalid_body', issues.join('; '));
        return;
      }
      let realRepo: string;
      try {
        realRepo = guardAdminRepoPath(parsed.data.repoPath);
      } catch (error) {
        sendError(res, 403, 'outside_workspace', error instanceof Error ? error.message : String(error));
        return;
      }
      const result = await rollbackWorktree(realRepo, {
        ...(parsed.data.targetRef !== undefined ? { targetRef: parsed.data.targetRef } : {}),
        ...(parsed.data.cleanUntracked !== undefined ? { cleanUntracked: parsed.data.cleanUntracked } : {}),
      });
      logger.info('git worktree rolled back via admin api', {
        repoPath: realRepo,
        branch: result.branch,
        currentHead: result.currentHead,
      });
      res.status(200).json({ repoPath: realRepo, ...result });
    }),
  );

  router.put(
    '/expose-mode',
    asyncHandler(async (req, res) => {
      const parsed = exposeModeSchemaBody.safeParse(req.body ?? {});
      if (!parsed.success) {
        sendError(res, 400, 'invalid_body', 'exposeMode must be "flat" or "meta"');
        return;
      }
      const next = await options.configStore.update((draft) => {
        draft.exposeMode = parsed.data.exposeMode;
        return draft;
      });
      res.status(200).json({ exposeMode: next.exposeMode, config: next });
    }),
  );

  /* ------------------------------------------------------------------------ */
  /* Scan / import                                                            */
  /* ------------------------------------------------------------------------ */

  router.post(
    '/scan',
    asyncHandler(async (req, res) => {
      if (!options.discoveryService) {
        sendError(res, 503, 'scanner_unavailable', 'Discovery service is not available');
        return;
      }
      const parsed = scanSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        sendError(res, 400, 'invalid_body', 'workspaceRoots must be an array of strings');
        return;
      }
      const result = await options.discoveryService.discoverAssets(
        parsed.data.workspaceRoots ? { workspaceRoots: parsed.data.workspaceRoots } : {},
      );
      res.status(200).json(result);
    }),
  );

  router.post(
    '/scan/import',
    asyncHandler(async (req, res) => {
      if (!options.discoveryService) {
        sendError(res, 503, 'scanner_unavailable', 'Discovery service is not available');
        return;
      }
      const parsed = importSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`);
        sendError(res, 400, 'invalid_body', issues.join('; '));
        return;
      }
      const result = await options.discoveryService.importDiscoveredItems({
        selection: {
          mcps: parsed.data.mcps as unknown as DiscoveredMcp[],
          skills: parsed.data.skills as unknown as DiscoveredSkill[],
        },
        ...(parsed.data.placeholders ? { placeholders: parsed.data.placeholders } : {}),
        ...(parsed.data.allowUnresolvedPlaceholders !== undefined
          ? { allowUnresolvedPlaceholders: parsed.data.allowUnresolvedPlaceholders }
          : {}),
        ...(parsed.data.overwrite !== undefined ? { overwrite: parsed.data.overwrite } : {}),
      });
      // Reload so subsequent requests observe the freshly imported entries.
      await options.configStore.reload();
      res.status(200).json({
        importedMcps: result.importedMcps,
        importedSkills: result.importedSkills,
        skipped: result.skipped,
        unresolvedPlaceholders: result.unresolvedPlaceholders,
        config: result.config,
      });
    }),
  );

  /* ------------------------------------------------------------------------ */
  /* Catalog + MCP control                                                    */
  /* ------------------------------------------------------------------------ */

  router.get(
    '/catalog',
    asyncHandler(async (_req, res) => {
      const cfg = config();
      const profile = cfg.profiles[cfg.activeProfile];
      const catalog = await options.toolRegistry.resolveEnabledCatalog();
      const statuses = options.mcpPool.listStatuses();
      let skills: Awaited<ReturnType<SkillsService['listSkills']>> = [];
      try {
        skills = options.skillsService.listSkills();
      } catch (error) {
        logger.warn('failed to list skills for catalog', {
          error: redactText(error instanceof Error ? error.message : String(error)),
        });
      }

      res.status(200).json({
        activeProfile: cfg.activeProfile,
        exposeMode: cfg.exposeMode,
              codingMode: cfg.codingMode,
              effectiveCodingMode: profile?.codingMode ?? cfg.codingMode,
        enabledBuiltinTools: profile?.enabledBuiltinTools ?? [],
        enabledMcpServers: profile?.enabledMcpServers ?? {},
        enabledSkills: profile?.enabledSkills ?? [],
        tools: catalog,
              // Full built-in/skill catalog (including switched-off tools) so the
              // exposure matrix can render every checkbox, not just the enabled ones.
              availableBuiltinTools: options.toolRegistry.listAvailableBuiltinTools(),
              allSkills: options.skillsService.listRegisteredSkills(),
        mcpServers: Object.entries(cfg.externalMcps).map(([serverId, serverCfg]) => ({
          serverId,
          ...serverCfg,
          status: statuses.find((s) => s.serverId === serverId) ?? null,
        })),
        skills,
        registeredSkills: Object.entries(cfg.skills).map(([id, entry]) => ({
          id,
          path: entry.path,
          enabled: entry.enabled !== false,
          ...(entry.description ? { description: entry.description } : {}),
        })),
      });
    }),
  );

  router.post(
    '/mcps/:serverId/probe',
    asyncHandler(async (req, res) => {
      const serverId = req.params.serverId ?? '';
      const result = await options.mcpPool.probeServer(serverId);
      res.status(result.ok ? 200 : 502).json(result);
    }),
  );

    /**
     * Per-tool inventory for one external MCP server — powers the single-tool
     * granularity switch matrix. `?refresh=true` bypasses the tool cache.
     */
    router.get(
      '/mcps/:serverId/tools',
      asyncHandler(async (req, res) => {
        const serverId = req.params.serverId ?? '';
        const serverCfg = config().externalMcps[serverId];
        if (!serverCfg) {
          sendError(res, 404, 'not_found', `Unknown external MCP server: "${serverId}"`);
          return;
        }
        try {
          const tools = await options.mcpPool.listToolsForServer(serverId, {
            forceRefresh: req.query.refresh === 'true',
          });
          res.status(200).json({
            serverId,
            whitelist: config().profiles[config().activeProfile]?.enabledMcpServers[serverId] ?? null,
            annotationOverrides: serverCfg.annotationOverrides ?? {},
            tools,
          });
        } catch (error) {
          sendError(
            res,
            502,
            'probe_failed',
            redactText(error instanceof Error ? error.message : String(error)),
          );
        }
      }),
    );

  router.post(
    '/mcps/:serverId/restart',
    asyncHandler(async (req, res) => {
      const serverId = req.params.serverId ?? '';
      const result = await options.mcpPool.restartServer(serverId);
      res.status(result.ok ? 200 : 502).json(result);
    }),
  );

  router.put(
    '/mcps/:serverId/annotations',
    asyncHandler(async (req, res) => {
      const serverId = req.params.serverId ?? '';
      const parsed = annotationsSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`);
        sendError(res, 400, 'invalid_body', issues.join('; '));
        return;
      }
      if (!config().externalMcps[serverId]) {
        sendError(res, 404, 'not_found', `Unknown external MCP server: "${serverId}"`);
        return;
      }
      const { toolName, annotations } = parsed.data;
      const next = await options.configStore.update((draft) => {
        const entry = draft.externalMcps[serverId];
        if (entry) {
          entry.annotationOverrides = {
            ...entry.annotationOverrides,
            [toolName]: { ...(entry.annotationOverrides[toolName] ?? {}), ...annotations },
          };
        }
        return draft;
      });
      const entry = next.externalMcps[serverId];
      res.status(200).json({
        serverId,
        toolName,
        annotations: entry?.annotationOverrides[toolName] ?? {},
        config: entry,
      });
    }),
  );

  /* ------------------------------------------------------------------------ */
  /* Profiles                                                                 */
  /* ------------------------------------------------------------------------ */

  router.put(
    '/profiles/:name',
    asyncHandler(async (req, res) => {
      const name = req.params.name ?? '';
      const parsed = profileUpdateSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`);
        sendError(res, 400, 'invalid_body', issues.join('; '));
        return;
      }
      const { renameTo, ...patch } = parsed.data;
      const existing = config().profiles[name];
      if (!existing && renameTo !== undefined) {
        sendError(res, 404, 'not_found', `Unknown profile: "${name}"`);
        return;
      }

      const next = await options.configStore.update((draft) => {
        const target = renameTo ?? name;
        if (renameTo !== undefined && renameTo !== name) {
          if (draft.profiles[renameTo]) {
            throw Object.assign(new Error(`Profile "${renameTo}" already exists`), { status: 409 });
          }
          delete draft.profiles[name];
          if (draft.activeProfile === name) draft.activeProfile = renameTo;
        }
        const base = draft.profiles[target] ?? {
          label: '',
          enabledBuiltinTools: [],
          enabledMcpServers: {},
          enabledSkills: [],
        };
              const { codingMode: rawCodingMode, ...restPatch } = patch;
              const merged = { ...base, ...restPatch } as HubConfig['profiles'][string];
              // `codingMode: null` removes the profile override so it inherits the
              // global value again — omitting the key entirely.
              if (rawCodingMode === null) {
                delete merged.codingMode;
              } else if (rawCodingMode !== undefined) {
                merged.codingMode = rawCodingMode;
              }
        draft.profiles[target] = merged;
        if (!draft.profiles[draft.activeProfile]) {
          draft.activeProfile = target;
        }
        return draft;
      });

      const target = renameTo ?? name;
      res.status(200).json({ name: target, profile: next.profiles[target], config: next });
    }),
  );

  router.delete('/profiles/:name', (req: Request, res: Response) => {
    const name = req.params.name ?? '';
    if (!config().profiles[name]) {
      sendError(res, 404, 'not_found', `Unknown profile: "${name}"`);
      return;
    }
    if (config().activeProfile === name) {
      sendError(res, 409, 'conflict', 'Cannot delete the active profile; activate another one first');
      return;
    }
    void options.configStore
      .update((draft) => {
        delete draft.profiles[name];
        return draft;
      })
      .then((next) => res.status(200).json({ deleted: name, config: next }))
      .catch((error: unknown) => {
        if (res.headersSent) return;
        sendError(res, 500, 'internal_error', redactText(error instanceof Error ? error.message : String(error)));
      });
  });

  router.post(
    '/profiles/activate',
    asyncHandler(async (req, res) => {
      const parsed = activateSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        sendError(res, 400, 'invalid_body', 'name is required');
        return;
      }
      const name = parsed.data.name;
      if (!config().profiles[name]) {
        sendError(res, 404, 'not_found', `Unknown profile: "${name}"`);
        return;
      }
      const next = await options.configStore.update((draft) => {
        draft.activeProfile = name;
        return draft;
      });
      res.status(200).json({ activeProfile: next.activeProfile, config: next });
    }),
  );

  /* ------------------------------------------------------------------------ */
  /* Audit logs                                                               */
  /* ------------------------------------------------------------------------ */

  router.get('/logs', (req: Request, res: Response) => {
    const limitRaw = Number(req.query.limit ?? 100);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, Math.trunc(limitRaw)), 500) : 100;
    const offsetRaw = Number(req.query.offset ?? 0);
    const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.trunc(offsetRaw)) : 0;
    const entries = options.auditService.listRecent({
      limit,
      offset,
      ...(typeof req.query.toolName === 'string' ? { toolName: req.query.toolName } : {}),
      ...(typeof req.query.event === 'string' ? { event: req.query.event } : {}),
      ...(req.query.ok === 'true' ? { ok: true } : {}),
      ...(req.query.ok === 'false' ? { ok: false } : {}),
    });
    res.status(200).json({ entries, limit, offset });
  });

  router.get('/logs/stream', (req: Request, res: Response) => {
    res.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    const write = (event: string, payload: unknown): void => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${event}\n`);
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    write('hello', { now: now(), note: 'super-mcp-hub audit stream' });
    for (const entry of options.auditService.listRecent({ limit: 20 }).reverse()) {
      write('audit', entry);
    }

    const unsubscribe = options.auditService.onAudit((entry: AuditLogEntry) => {
      write('audit', entry);
    });
    const heartbeat = setInterval(() => write('ping', { ts: now() }), 15_000);
    heartbeat.unref?.();

    const cleanup = (): void => {
      clearInterval(heartbeat);
      unsubscribe();
    };
    req.on('close', cleanup);
    req.on('end', cleanup);
    res.on('error', cleanup);
  });

  /* ------------------------------------------------------------------------ */
  /* OAuth emergency revocation                                               */
  /* ------------------------------------------------------------------------ */

  router.post(
    '/oauth/revoke-all',
    asyncHandler(async (req, res) => {
      const parsed = revokeSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        sendError(res, 400, 'invalid_body', 'clearDcrClients must be a boolean');
        return;
      }
      const result = options.oauthStore.revokeAllTokens(parsed.data.clearDcrClients === true);
      options.auditService.record({
        level: 'warn',
        event: 'oauth.revoke_all',
        ok: true,
        ...(req.ip ? { ip: req.ip } : {}),
        resultSummary: `revoked=${result.revokedTokens} clearedCodes=${result.deletedAuthCodes} dcrClients=${result.deletedDcrClients}`,
      });
            logger.warn('all OAuth tokens revoked via admin API', {
              revokedTokens: result.revokedTokens,
              deletedAuthCodes: result.deletedAuthCodes,
              deletedDcrClients: result.deletedDcrClients,
            });
      res.status(200).json(result);
    }),
  );

  /* ------------------------------------------------------------------------ */
  /* Process restart                                                          */
  /* ------------------------------------------------------------------------ */

  router.post('/restart', (_req: Request, res: Response) => {
    res.status(202).json({ restarting: true });
    const restart = options.restartProcess ?? defaultRestartProcess;
    setTimeout(() => {
      try {
        restart();
      } catch (error) {
        logger.error('restart failed', {
          error: redactText(error instanceof Error ? error.message : String(error)),
        });
      }
    }, 150).unref?.();
  });

  /* ------------------------------------------------------------------------ */
  /* Built-in FRPC                                                            */
  /* ------------------------------------------------------------------------ */

  /** Resolves the supervisor or answers 503 when this app has none. */
  const requireFrpc = (res: Response): FrpcSupervisor | undefined => {
    if (!options.frpcSupervisor) {
      sendError(res, 503, 'frpc_unavailable', '内置 FRPC 托管服务不可用（Admin 应用未注入 supervisor）');
      return undefined;
    }
    return options.frpcSupervisor;
  };

  router.get(
    '/frpc',
    asyncHandler(async (_req, res) => {
      const supervisor = requireFrpc(res);
      if (!supervisor) return;
      const status = await supervisor.status();
      res.status(200).json({
        status,
        logs: supervisor.getLogs(120),
          bundled: options.frpcVendor ? await options.frpcVendor.summarize() : null,
        env: {
          gatewayPort: options.env.gatewayPort,
          adminPort: options.env.adminPort,
          publicUrl: options.env.hubPublicUrl,
        },
      });
    }),
  );

    /* ------------------------------------------------------------------------ */
    /* Bundled frpc binaries (self-check + on-demand download)                   */
    /* ------------------------------------------------------------------------ */

    const requireVendor = (res: Response): FrpcVendorService | undefined => {
      if (!options.frpcVendor) {
        sendError(res, 503, 'frpc_vendor_unavailable', '内置 frpc 管理服务不可用');
        return undefined;
      }
      return options.frpcVendor;
    };

    /** What the host needs, what is installed, and where downloads land. */
    router.get(
      '/frpc/bundled',
      asyncHandler(async (_req, res) => {
        const vendor = requireVendor(res);
        if (!vendor) return;
        res.status(200).json({ bundled: await vendor.summarize() });
      }),
    );

    const downloadBodySchema = z
      .object({
        platform: z.string().min(1).max(32),
        arch: z.string().min(1).max(32),
      })
      .strict();

    /** Downloads one target straight into the bundled vendor directory. */
    router.post(
      '/frpc/bundled/download',
      asyncHandler(async (req, res) => {
        const vendor = requireVendor(res);
        if (!vendor) return;
        const parsed = downloadBodySchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          sendError(res, 400, 'invalid_body', 'platform and arch are required');
          return;
        }

        const result = await vendor.download(parsed.data.platform, parsed.data.arch);
        logger.info('bundled frpc download finished', {
          target: result.target,
          ok: result.ok,
          antivirusSuspect: result.antivirusSuspect,
        });

        // A successful download can make the built-in FRPC startable without any
        // further action, so re-apply the switch when it is enabled.
        let applied: { ok: boolean; message: string } | undefined;
        if (result.ok && options.frpcSupervisor && config().frpc.enabled) {
          applied = await options.frpcSupervisor.applyConfig();
        }

        res.status(result.ok ? 200 : 409).json({
          ...result,
          ...(applied ? { applied } : {}),
          bundled: await vendor.summarize(),
          status: options.frpcSupervisor ? await options.frpcSupervisor.status() : null,
        });
      }),
    );

    router.delete('/frpc/bundled/:platform/:arch', (req: Request, res: Response) => {
      const vendor = requireVendor(res);
      if (!vendor) return;
      const platform = req.params.platform ?? '';
      const arch = req.params.arch ?? '';
      if (platform === '' || arch === '') {
        sendError(res, 400, 'invalid_body', 'platform and arch are required');
        return;
      }
      const result = vendor.remove(platform, arch);
      res.status(result.ok ? 200 : 500).json(result);
    });

  router.put(
    '/frpc',
    asyncHandler(async (req, res) => {
      const supervisor = requireFrpc(res);
      if (!supervisor) return;
      const parsed = frpcSettingsSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`);
        sendError(res, 400, 'invalid_body', issues.join('; '));
        return;
      }
      const patch = parsed.data;
      await options.configStore.update((draft) => {
              const { auth, transport, tls, log, ...scalars } = patch;
              Object.assign(draft.frpc, scalars);
              if (auth !== undefined) {
                draft.frpc.auth = {
                  ...draft.frpc.auth,
                  ...(auth.method !== undefined ? { method: auth.method } : {}),
                  ...(auth.tokenEnv !== undefined ? { tokenEnv: auth.tokenEnv } : {}),
                  ...(auth.additionalScopes !== undefined ? { additionalScopes: auth.additionalScopes } : {}),
                  // Nested objects must be merged, not replaced, or saving the auth
                  // method would silently wipe the OIDC block.
                  ...(auth.oidc !== undefined ? { oidc: { ...draft.frpc.auth.oidc, ...auth.oidc } } : {}),
                };
              }
              if (transport !== undefined) {
                draft.frpc.transport = { ...draft.frpc.transport, ...transport };
              }
              if (tls !== undefined) {
                draft.frpc.tls = { ...draft.frpc.tls, ...tls };
              }
              if (log !== undefined) {
                draft.frpc.log = { ...draft.frpc.log, ...log };
              }
        return draft;
      });
      const applied = await supervisor.applyConfig();
      logger.info('frpc settings updated', { keys: Object.keys(patch), applied: applied.ok });
      const [status, logs] = [await supervisor.status(), supervisor.getLogs(120)];
      res.status(applied.ok ? 200 : 409).json({
        applied,
        status,
        logs,
        config: config().frpc,
      });
    }),
  );

  router.put(
    '/frpc/proxies',
    asyncHandler(async (req, res) => {
      const supervisor = requireFrpc(res);
      if (!supervisor) return;
      const parsed = frpcProxiesSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`);
        sendError(res, 400, 'invalid_body', issues.join('; '));
        return;
      }
      const existing = new Map(config().frpc.proxies.map((proxy) => [proxy.name, proxy]));
            const merged = parsed.data.proxies.map((body) => mergeFrpcProxy(existing.get(body.name), body));

            // Re-validate the whole candidate config: a structural error (missing
            // remotePort, duplicate name) and an Admin-port mapping both have to be a
            // 400 here rather than a tunnel that refuses to start at the next boot.
            let proxies: HubConfig['frpc']['proxies'];
      try {
              proxies = hubConfigSchema.parse({
                ...config(),
                frpc: { ...config().frpc, proxies: merged },
              }).frpc.proxies;
      } catch (error) {
        sendError(
          res,
          400,
          'invalid_body',
          redactText(error instanceof Error ? error.message : String(error)),
        );
        return;
      }

            const isolationProblems = validateProxyTargets(
              proxies.filter((proxy) => proxy.enabled).map((proxy) => resolveProxy(proxy, options.env.gatewayPort)),
              options.env,
            );
            if (isolationProblems.length > 0) {
              sendError(res, 400, 'admin_port_isolation', isolationProblems.join('；'));
              return;
            }

            await options.configStore.update((draft) => {
              draft.frpc.proxies = proxies;
              return draft;
            });

      const applied = await supervisor.applyConfig();
      res.status(applied.ok ? 200 : 409).json({
        applied,
        status: await supervisor.status(),
        proxies: config().frpc.proxies,
      });
    }),
  );

  router.post(
    '/frpc/start',
    asyncHandler(async (_req, res) => {
      const supervisor = requireFrpc(res);
      if (!supervisor) return;
      const result = await supervisor.start();
      logger.info('frpc start requested', { ok: result.ok });
      res.status(result.ok ? 200 : 409).json({ ...result, status: await supervisor.status() });
    }),
  );

  router.post(
    '/frpc/stop',
    asyncHandler(async (_req, res) => {
      const supervisor = requireFrpc(res);
      if (!supervisor) return;
      const result = await supervisor.stop('stopped from console');
      logger.info('frpc stop requested', { ok: result.ok });
      res.status(result.ok ? 200 : 500).json({ ...result, status: await supervisor.status() });
    }),
  );

  router.post(
    '/frpc/restart',
    asyncHandler(async (_req, res) => {
      const supervisor = requireFrpc(res);
      if (!supervisor) return;
      const result = await supervisor.restart();
      logger.info('frpc restart requested', { ok: result.ok });
      res.status(result.ok ? 200 : 409).json({ ...result, status: await supervisor.status() });
    }),
  );

  router.post(
    '/frpc/verify',
    asyncHandler(async (_req, res) => {
      const supervisor = requireFrpc(res);
      if (!supervisor) return;
      const result = await supervisor.verify();
      res.status(200).json({ ...result, status: await supervisor.status() });
    }),
  );

  router.get('/frpc/logs', (req: Request, res: Response) => {
    const supervisor = requireFrpc(res);
    if (!supervisor) return;
    const limitRaw = Number(req.query.limit ?? 200);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, Math.trunc(limitRaw)), 400) : 200;
    res.status(200).json({ logs: supervisor.getLogs(limit) });
  });

  router.delete('/frpc/logs', (_req: Request, res: Response) => {
    const supervisor = requireFrpc(res);
    if (!supervisor) return;
    supervisor.clearLogs();
    res.status(200).json({ cleared: true, logs: [] });
  });

  router.use((req: Request, res: Response) => {
    sendError(res, 404, 'not_found', `no admin route for ${req.method} ${req.path}`, { path: req.path });
  });

  return router;
}

function defaultRestartProcess(): void {
  const child = spawn(process.execPath, process.argv.slice(1), {
    detached: true,
    stdio: 'ignore',
    env: process.env,
    windowsHide: true,
  });
  child.unref();
  process.exit(0);
}