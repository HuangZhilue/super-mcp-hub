/**
 * Phase 5 — local Admin REST API (port 3334 only).
 *
 * This router must never be mounted on the Gateway (3333): it exposes full
 * configuration mutation, MCP process control and audit streaming. The Gateway
 * isolation guard in `index.ts` rejects `/api/admin/*` before routing.
 */
import { spawn } from 'node:child_process';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import type { AuditLogEntry, AuditService } from '../../core/audit.service.js';
import {
  annotationOverrideSchema,
  codingModeSchema,
  exposeModeSchema,
  profileSchema,
  type ConfigStore,
  type HubConfig,
} from '../../core/config.store.js';
import type { HubDatabase } from '../../core/db.js';
import type { HubEnv } from '../../core/env.js';
import { redactText, rootLogger, type Logger } from '../../core/logger.js';
import { DoctorService, type DoctorProbe } from '../doctor/doctor.service.js';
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
  /** Runs `npm run dev` (or another launcher) and restarts the process. */
  restartProcess?: () => void;
  doctorProbe?: DoctorProbe;
  skipDoctorNetwork?: boolean;
  logger?: Logger;
  now?: () => number;
}

const securityUpdateSchema = z
  .object({
    codingMode: codingModeSchema.optional(),
    workspaceRoots: z.array(z.string().min(1)).optional(),
    protectedBranches: z.array(z.string().min(1)).optional(),
    blockedCommandPatterns: z.array(z.string()).optional(),
    publicDiffReview: z.boolean().optional(),
    allowReviewActions: z.boolean().optional(),
    exposeMode: exposeModeSchema.optional(),
    publicBaseUrl: z.string().url().optional(),
  })
  .strict();

const profileUpdateSchema = profileSchema
  .partial()
  .extend({
    renameTo: z.string().min(1).max(64).optional(),
  })
  .passthrough();

const activateSchema = z.object({ name: z.string().min(1) });

const exposeModeSchemaBody = z.object({ exposeMode: exposeModeSchema });

const scanSchema = z.object({
  workspaceRoots: z.array(z.string()).optional(),
});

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

function sendError(res: Response, status: number, error: string, message: string, extra?: unknown): void {
  res.status(status).json({ error, message, ...(extra !== undefined ? { extra } : {}) });
}

function asyncHandler(
  fn: (req: Request, res: Response) => Promise<void> | void,
): (req: Request, res: Response) => void {
  return (req, res) => {
    void Promise.resolve(fn(req, res)).catch((error: unknown) => {
      if (res.headersSent) return;
      sendError(res, 500, 'internal_error', redactText(error instanceof Error ? error.message : String(error)));
    });
  };
}

function todayStart(now: number): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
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
        logger: logger.child('doctor'),
        now,
        ...(options.doctorProbe ? { probe: options.doctorProbe } : {}),
        ...(options.skipDoctorNetwork !== undefined ? { skipNetwork: options.skipDoctorNetwork } : {}),
      });
      const report = await doctor.run();
      res.status(200).json(report);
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
        enabledBuiltinTools: profile?.enabledBuiltinTools ?? [],
        enabledMcpServers: profile?.enabledMcpServers ?? {},
        enabledSkills: profile?.enabledSkills ?? [],
        tools: catalog,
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
        const merged = { ...base, ...patch } as HubConfig['profiles'][string];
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
        sendError(res, 500, 'internal_error', error instanceof Error ? error.message : String(error));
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