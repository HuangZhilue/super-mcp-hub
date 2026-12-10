import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import type { Server } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { AuditService } from './core/audit.service.js';
import { REPO_ROOT, getEnv, type HubEnv } from './core/env.js';
import { ConfigStore, getConfigStore, type HubConfig } from './core/config.store.js';
import { HubDatabase, getDb, type HubDatabase as HubDatabaseType } from './core/db.js';
import { createLogger, redactText, rootLogger, type Logger } from './core/logger.js';
import { createAdminRouter } from './modules/admin-api/admin.router.js';
import { DoctorService, type DoctorProbe } from './modules/doctor/doctor.service.js';
import { FrpcSupervisor } from './modules/frpc/frpc.supervisor.js';
import { FrpcVendorService } from './modules/frpc/frpc.vendor.js';
import { createMcpGatewayRouter } from './modules/gateway/mcp-gateway.router.js';
import { ToolRegistryService } from './modules/gateway/tool-registry.service.js';
import { McpPoolService } from './modules/mcp-pool/mcp-pool.service.js';
import { createOAuthRouter } from './modules/oauth/oauth.router.js';
import { OAuthStore } from './modules/oauth/oauth.store.js';
import { createReviewApiRouter, createReviewPageRouter } from './modules/review/review.router.js';
import { ReviewService } from './modules/review/review.service.js';
import { DiscoveryService } from './modules/scanner/discovery.service.js';
import { SkillsService } from './modules/skills/skills.service.js';

/** Paths the Gateway (public, FRP-mapped) port is ever allowed to serve. */
export const GATEWAY_ALLOWED_PREFIXES = [
  '/health',
  '/.well-known',
  '/oauth',
  '/mcp',
  '/review',
  '/api/review',
] as const;

/** Paths that must never exist on the Gateway port — admin surface is 3334 only. */
export const GATEWAY_FORBIDDEN_PREFIXES = ['/api/admin'] as const;

/**
 * Physical isolation guard for the Gateway port.
 *
 * Admin endpoints are rejected before any routing happens, so a future module
 * cannot accidentally mount `/api/admin/*` on the public port even if it tries.
 */
export function isGatewayPathAllowed(pathname: string): boolean {
  const normalized = normalizePath(pathname);
  if (isForbiddenGatewayPath(normalized)) return false;
  return GATEWAY_ALLOWED_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`),
  );
}

export function isForbiddenGatewayPath(pathname: string): boolean {
  const normalized = normalizePath(pathname);
  return GATEWAY_FORBIDDEN_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
}

function normalizePath(pathname: string): string {
  const lower = pathname.toLowerCase();
  const collapsed = lower.replace(/\/{2,}/g, '/');
  return collapsed.length > 1 && collapsed.endsWith('/') ? collapsed.slice(0, -1) : collapsed;
}

/** Dependencies shared by the Gateway and Admin apps. */
export interface AppDependencies {
  config?: HubConfig;
  configStore?: ConfigStore;
  db?: HubDatabaseType;
  oauthStore?: OAuthStore;
  auditService?: AuditService;
  skillsService?: SkillsService;
  mcpPool?: McpPoolService;
  toolRegistry?: ToolRegistryService;
  discoveryService?: DiscoveryService;
  reviewService?: ReviewService;
    /**
     * Built-in FRPC supervisor. Owned by `startHub`; the admin API only commands
     * it, so a test can inject a fake and assert on the commands it receives.
     */
    frpcSupervisor?: FrpcSupervisor;
      /** Manages bundled frpc binaries (self-check + on-demand download). */
      frpcVendor?: FrpcVendorService;
  doctorProbe?: DoctorProbe;
  skipDoctorNetwork?: boolean;
  /** Console status-lamp probe override (tests inject deterministic values). */
  statusProbe?: (url: string) => Promise<number | null>;
  /** Native folder picker override (tests inject a deterministic result). */
  pickWorkspaceDirectory?: () => Promise<string | null>;
  restartProcess?: () => void;
  logger?: Logger;
  env?: HubEnv;
  now?: () => number;
}

export type AppRole = 'gateway' | 'admin';

interface ResolvedDeps {
  env: HubEnv;
  config: HubConfig;
  getConfig: () => HubConfig;
  db: HubDatabaseType;
  oauthStore: OAuthStore;
  auditService: AuditService;
  toolRegistry?: ToolRegistryService;
  reviewService: ReviewService;
  logger: Logger;
  configStorePath: string;
  now?: () => number;
}

function resolveDeps(deps: AppDependencies, role: AppRole): ResolvedDeps {
  const env = deps.env ?? getEnv();
  const store = deps.configStore ?? getConfigStore();
  const config = deps.config ?? store.cachedConfig ?? store.loadSync();
  const getConfig = (): HubConfig =>
    deps.config !== undefined ? deps.config : (store.cachedConfig ?? store.loadSync());
  const db = deps.db ?? getDb();
  const oauthStore = deps.oauthStore ?? new OAuthStore({ db, env, now: deps.now });
  const logger = deps.logger ?? rootLogger.child(role);
  const auditService =
    deps.auditService ?? new AuditService({ db, logger: logger.child('audit'), now: deps.now });
  const reviewService =
    deps.reviewService ??
    new ReviewService({
      db,
      env,
      getConfig,
      logger: logger.child('review'),
      ...(deps.now ? { now: deps.now } : {}),
    });
  const toolRegistry =
    role === 'gateway'
      ? (deps.toolRegistry ??
        new ToolRegistryService(
          {
            getConfig,
            env,
            logger: logger.child('tools'),
            createReviewLink: (request) => reviewService.createReviewLink(request),
          },
          {
            auditService,
            ...(deps.skillsService ? { skillsService: deps.skillsService } : {}),
            ...(deps.mcpPool ? { mcpPool: deps.mcpPool } : {}),
          },
        ))
      : deps.toolRegistry;
  return {
    env,
    config,
    getConfig,
    db,
    oauthStore,
    auditService,
    toolRegistry,
    reviewService,
    logger,
    configStorePath: store.configPath,
    now: deps.now,
  };
}

function applyCommonMiddleware(app: Express): void {
  app.disable('x-powered-by');
  app.set('etag', false);
  app.use(express.json({ limit: '4mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));
}

function jsonNotFound(_req: Request, res: Response): void {
  res.status(404).json({ error: 'not_found' });
}

function errorHandler(logger: Logger) {
  return (error: unknown, req: Request, res: Response, _next: NextFunction): void => {
    const message = error instanceof Error ? error.message : String(error);
    const status =
      typeof error === 'object' && error !== null && 'status' in error
        ? (error as { status?: unknown }).status
        : undefined;
    const type =
      typeof error === 'object' && error !== null && 'type' in error
        ? (error as { type?: unknown }).type
        : undefined;

    if (status === 400 && type === 'entity.parse.failed') {
      if (res.headersSent) return;
      if (req.path === '/mcp' || req.path.startsWith('/mcp/')) {
        res.status(400).json({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: invalid JSON' },
        });
        return;
      }
      res.status(400).json({ error: 'invalid_json', message });
      return;
    }

    logger.error('unhandled request error', { error });
    if (res.headersSent) return;
    res.status(500).json({ error: 'internal_error', message: redactText(message) });
  };
}

function healthPayload(role: AppRole, deps: ResolvedDeps, uptimeSec: number): Record<string, unknown> {
  return {
    status: 'ok',
    role,
    uptimeSec,
    node: process.version,
    port: role === 'gateway' ? deps.env.gatewayPort : deps.env.adminPort,
    adminIsolation: role === 'gateway' ? 'enforced' : 'local-only',
    ...(role === 'admin'
      ? {
          configPath: deps.configStorePath,
          dbPath: deps.db.dbPath,
          tables: deps.db.stats(),
        }
      : {}),
  };
}

/**
 * Public Gateway app (port 3333, bound to 127.0.0.1 for FRP).
 * Serves `/health`, OAuth 2.1 + DCR (`/.well-known/*`, `/oauth/*`), and in
 * later phases `/mcp` and opt-in `/review/:token`.
 */
export function createGatewayApp(deps: AppDependencies = {}): Express {
  const resolved = resolveDeps(deps, 'gateway');
  const app = express();
  // Trust X-Forwarded-For from loopback proxies (VPS Nginx/OpenResty -> FRPS -> local FRPC)
  // so audit logs and OAuth IP rate limits see the real client IP instead of 127.0.0.1.
  app.set('trust proxy', 'loopback');
  applyCommonMiddleware(app);

  // Isolation guard runs before routing so nothing can slip past it.
  app.use((req, res, next) => {
    if (isGatewayPathAllowed(req.path)) {
      next();
      return;
    }
    resolved.logger.warn('blocked request on gateway port', { path: req.path, ip: req.ip });
    jsonNotFound(req, res);
  });

  app.get('/health', (_req, res) => {
    res.status(200).json(healthPayload('gateway', resolved, Math.round(process.uptime())));
  });

  app.use(
    createOAuthRouter({
      store: resolved.oauthStore,
      env: resolved.env,
      logger: resolved.logger,
      now: resolved.now,
    }),
  );

    // Public Diff review — the page is only reachable when publicDiffReview=true
    // (the routers themselves enforce the 404 gate, config is read live).
    app.use(
      '/review',
      createReviewPageRouter({
        reviewService: resolved.reviewService,
        getConfig: resolved.getConfig,
        env: resolved.env,
        admin: false,
        logger: resolved.logger,
      }),
    );
    app.use(
      '/api/review',
      createReviewApiRouter({
        reviewService: resolved.reviewService,
        getConfig: resolved.getConfig,
        env: resolved.env,
        admin: false,
        logger: resolved.logger,
      }),
    );

  app.use(
    '/mcp',
    createMcpGatewayRouter({
      oauthStore: resolved.oauthStore,
      toolRegistry: resolved.toolRegistry!,
      env: resolved.env,
      logger: resolved.logger,
    }),
  );

  app.use(jsonNotFound);
  app.use(errorHandler(resolved.logger));

  return app;
}

/**
 * Loopback-only Admin app (port 3334): `/api/admin/*` plus (from Phase 6) the
 * Vue console. This app is never reachable through FRP.
 */
export function createAdminApp(deps: AppDependencies = {}): Express {
  const resolved = resolveDeps(deps, 'admin');
  const app = express();
  applyCommonMiddleware(app);

  app.get('/health', (_req, res) => {
    res.status(200).json(healthPayload('admin', resolved, Math.round(process.uptime())));
  });

  const store = deps.configStore ?? getConfigStore();
  const skillsService =
    deps.skillsService ??
    new SkillsService({ getConfig: resolved.getConfig, logger: resolved.logger.child('skills') });
  const mcpPool =
    deps.mcpPool ??
    new McpPoolService({ getConfig: resolved.getConfig, logger: resolved.logger.child('mcp-pool') });
  const toolRegistry =
    deps.toolRegistry ??
    new ToolRegistryService(
      {
        getConfig: resolved.getConfig,
        env: resolved.env,
        logger: resolved.logger.child('tools'),
        createReviewLink: (request) => resolved.reviewService.createReviewLink(request),
      },
      { auditService: resolved.auditService, skillsService, mcpPool },
    );
  const discoveryService =
    deps.discoveryService ??
    new DiscoveryService({
      getConfig: resolved.getConfig,
      configStore: store,
      logger: resolved.logger.child('scanner'),
    });

  app.use(
    '/api/admin',
    createAdminRouter({
      env: resolved.env,
      getConfig: resolved.getConfig,
      configStore: store,
      db: resolved.db,
      oauthStore: resolved.oauthStore,
      auditService: resolved.auditService,
      toolRegistry,
      mcpPool,
      skillsService,
      discoveryService,
      reviewService: resolved.reviewService,
      ...(deps.doctorProbe ? { doctorProbe: deps.doctorProbe } : {}),
            ...(deps.frpcSupervisor ? { frpcSupervisor: deps.frpcSupervisor } : {}),
      ...(deps.frpcVendor ? { frpcVendor: deps.frpcVendor } : {}),
      ...(deps.skipDoctorNetwork !== undefined ? { skipDoctorNetwork: deps.skipDoctorNetwork } : {}),
      ...(deps.statusProbe ? { statusProbe: deps.statusProbe } : {}),
      ...(deps.pickWorkspaceDirectory ? { pickWorkspaceDirectory: deps.pickWorkspaceDirectory } : {}),
      ...(deps.restartProcess ? { restartProcess: deps.restartProcess } : {}),
      logger: resolved.logger,
      ...(deps.now ? { now: deps.now } : {}),
    }),
  );

  // Local Diff review endpoints (no password re-confirmation on loopback).
  app.use(
    '/api/review',
    createReviewApiRouter({
      reviewService: resolved.reviewService,
      getConfig: resolved.getConfig,
      env: resolved.env,
      admin: true,
      logger: resolved.logger,
    }),
  );
  app.use(
    '/review',
    createReviewPageRouter({
      reviewService: resolved.reviewService,
      getConfig: resolved.getConfig,
      env: resolved.env,
      admin: true,
      logger: resolved.logger,
    }),
  );

  // Phase 6 ships the Vue console into `web/dist`. When that build exists the
  // Admin port serves it (with an SPA fallback); until then the root reports
  // where the console will live instead of 404ing.
  const configRelativeDist = path.resolve(path.dirname(resolved.env.configPath), '..', 'web', 'dist');
  const repoDist = path.join(REPO_ROOT, 'web', 'dist');
  const distExists = (dir: string): boolean => {
    try {
      return fs.statSync(path.join(dir, 'index.html')).isFile();
    } catch {
      return false;
    }
  };
  const webDistDir = distExists(configRelativeDist)
    ? configRelativeDist
    : resolved.env.nodeEnv !== 'test' && distExists(repoDist)
      ? repoDist
      : configRelativeDist;
  const hasWebConsole = distExists(webDistDir);

  if (hasWebConsole) {
    app.use(
      express.static(webDistDir, {
        index: false,
        maxAge: 0,
        setHeaders: (res, filePath) => {
          // Hashed Vite assets are immutable; index.html must never be cached.
          res.setHeader(
            'Cache-Control',
            filePath.endsWith('index.html') ? 'no-store' : 'public, max-age=31536000, immutable',
          );
        },
      }),
    );
    const spaFallback = (_req: Request, res: Response): void => {
      res.setHeader('Cache-Control', 'no-store');
      res.sendFile(path.join(webDistDir, 'index.html'));
    };
    app.get('/', spaFallback);
        // Gateway-owned namespaces (OAuth, well-known metadata, MCP, review API,
        // health) must never be answered by the SPA shell — they either 404 here
        // (Admin is not their host) or are handled by their own routers above.
        app.get(
          /^\/(?!api\/|review\/|health$|\.well-known\/|oauth\/|mcp(?:\/|$)).*/,
          spaFallback,
        );
  } else {
  app.get('/', (_req, res) => {
    res.status(200).json({
      name: 'super-mcp-hub-admin',
      status: 'ok',
      api: '/api/admin/overview',
      console: 'Vue 3 console is served from web/dist in Phase 6',
      ports: { admin: resolved.env.adminPort, gateway: resolved.env.gatewayPort },
    });
  });
  }

  app.use(jsonNotFound);
  app.use(errorHandler(resolved.logger));

  return app;
}

/* -------------------------------------------------------------------------- */
/* Server lifecycle                                                           */
/* -------------------------------------------------------------------------- */

export interface HubInstance {
  gatewayServer: Server;
  adminServer: Server;
  gatewayUrl: string;
  adminUrl: string;
  /** Built-in FRPC supervisor (undefined when the caller injected nothing). */
  frpc?: FrpcSupervisor;
    /** Bundled frpc binary manager. */
    frpcVendor?: FrpcVendorService;
  stop(): Promise<void>;
}

export interface StartHubOptions extends AppDependencies {
  /** Bind host for the gateway port; loopback by default (FRP proxies to it). */
  gatewayHost?: string;
  /** Bind host for the admin port; loopback is mandatory in production. */
  adminHost?: string;
}

function listen(app: Express, port: number, host: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host);
    server.once('listening', () => {
      server.removeListener('error', reject);
      resolve(server);
    });
    server.once('error', reject);
  });
}

function closeServer(server: Server, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      server.closeAllConnections?.();
      resolve();
    }, timeoutMs);
    timer.unref?.();

    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function startHub(options: StartHubOptions = {}): Promise<HubInstance> {
  const env = options.env ?? getEnv();
  const configStore = options.configStore ?? new ConfigStore({ configPath: env.configPath });
  await configStore.ensureInitialized();
  await configStore.load();
  const db = options.db ?? new HubDatabase({ dbPath: env.dbPath });
  const oauthStore = options.oauthStore ?? new OAuthStore({ db, env });
  const logger = (options.logger ?? rootLogger).child('bootstrap');
  const getConfig = (): HubConfig =>
    options.config !== undefined
      ? options.config
      : (configStore.cachedConfig ?? configStore.loadSync());
  const auditService =
    options.auditService ??
    new AuditService({ db, logger: logger.child('audit'), now: options.now });
  const skillsService =
    options.skillsService ??
    new SkillsService({ getConfig, logger: logger.child('skills') });
  const mcpPool =
    options.mcpPool ??
    new McpPoolService({ getConfig, logger: logger.child('mcp-pool') });
    const reviewService =
      options.reviewService ??
      new ReviewService({
        db,
        env,
        getConfig,
        logger: logger.child('review'),
        ...(options.now ? { now: options.now } : {}),
      });
  const toolRegistry =
    options.toolRegistry ??
    new ToolRegistryService(
      {
        getConfig,
        env,
        logger: logger.child('tools'),
          createReviewLink: (request) => reviewService.createReviewLink(request),
      },
      {
        auditService,
        skillsService,
        mcpPool,
      },
    );
    const discoveryService =
      options.discoveryService ??
      new DiscoveryService({ getConfig, configStore, logger: logger.child('scanner') });

      // The FRPC supervisor lives for the whole Hub lifetime: the Admin API commands
      // it and `stop()` tears it down, so the switch really does follow the Hub.
      const frpcSupervisor =
        options.frpcSupervisor ??
        new FrpcSupervisor({ env, getConfig, logger: logger.child('frpc') });
      const frpcVendor =
        options.frpcVendor ?? new FrpcVendorService({ env, logger: logger.child('frpc-vendor') });

  const gatewayApp = createGatewayApp({
    env,
    ...(options.config !== undefined ? { config: options.config } : {}),
    configStore,
    db,
    oauthStore,
    auditService,
    skillsService,
    mcpPool,
    toolRegistry,
      reviewService,
      discoveryService,
    logger,
  });
  const adminApp = createAdminApp({
    env,
    ...(options.config !== undefined ? { config: options.config } : {}),
    configStore,
    db,
    oauthStore,
    auditService,
    skillsService,
    mcpPool,
    toolRegistry,
      reviewService,
      discoveryService,
          frpcSupervisor,
          frpcVendor,
      ...(options.doctorProbe ? { doctorProbe: options.doctorProbe } : {}),
      ...(options.skipDoctorNetwork !== undefined
        ? { skipDoctorNetwork: options.skipDoctorNetwork }
        : {}),
      ...(options.restartProcess ? { restartProcess: options.restartProcess } : {}),
    logger,
  });

  const gatewayHost = options.gatewayHost ?? '127.0.0.1';
  const adminHost = options.adminHost ?? '127.0.0.1';

  if (adminHost !== '127.0.0.1' && adminHost !== '::1' && adminHost !== 'localhost') {
    throw new Error(`ADMIN_PORT must bind to loopback, refusing host "${adminHost}"`);
  }

  const ownedDb = options.db === undefined;
  const ownedToolRegistry = options.toolRegistry === undefined;

  const gatewayServer = await listen(gatewayApp, env.gatewayPort, gatewayHost);
  let adminServer: Server;
  try {
    adminServer = await listen(adminApp, env.adminPort, adminHost);
  } catch (error) {
    await closeServer(gatewayServer);
    if (ownedToolRegistry) await toolRegistry.dispose();
    if (ownedDb) db.close();
    throw error;
  }

  logger.info('gateway listening', {
    url: `http://${gatewayHost}:${env.gatewayPort}`,
    publicUrl: env.hubPublicUrl,
  });
  logger.info('admin listening (loopback only)', { url: `http://${adminHost}:${env.adminPort}` });

  // Autostart happens only after both ports are up: frpc maps the Gateway port,
    // so starting it earlier would advertise a dead endpoint.
    const frpcStart = await frpcSupervisor.applyConfig();
    if (env.nodeEnv !== 'test') {
      if (frpcStart.ok) {
        const status = await frpcSupervisor.status();
        logger.info('built-in frpc ready', {
          enabled: status.enabled,
          state: status.state,
          proxies: status.proxies.length,
        });
      } else {
        logger.warn('built-in frpc not started', { message: frpcStart.message });
      }
    }

    let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    logger.info('shutting down');
      await frpcSupervisor.dispose();
    await Promise.all([closeServer(gatewayServer), closeServer(adminServer)]);
    await toolRegistry.dispose();
    db.close();
    logger.info('shutdown complete');
  };

  return {
    gatewayServer,
    adminServer,
    gatewayUrl: `http://${gatewayHost}:${env.gatewayPort}`,
    adminUrl: `http://${adminHost}:${env.adminPort}`,
      frpc: frpcSupervisor,
      frpcVendor,
    stop,
  };
}

/* -------------------------------------------------------------------------- */
/* Entry point                                                                */
/* -------------------------------------------------------------------------- */

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

/**
 * Installs graceful-shutdown handlers for SIGINT/SIGTERM.
 *
 * Extracted from `main()` so the lifecycle is unit-testable: the returned
 * `trigger()` runs the exact same code path a real OS signal would, without
 * killing the test process. Handlers are idempotent and enforce a hard timeout.
 */
export interface ShutdownController {
  trigger(signal: string): Promise<void>;
  readonly isShuttingDown: boolean;
}

/** Minimal signal source so tests can substitute a fake emitter. */
export interface SignalSource {
  on(event: 'SIGINT' | 'SIGTERM', listener: (signal: NodeJS.Signals) => void): unknown;
}

export function installShutdownHandlers(
  instance: Pick<HubInstance, 'stop'>,
  options: {
    logger?: Logger;
    /** Hard-exit delay; set to 0 to disable forced exit (tests). */
    forceExitAfterMs?: number;
    /** Replacement for `process.exit` (tests). */
    exit?: (code: number) => void;
    /** Process-like emitter to attach SIGINT/SIGTERM (tests). */
    signals?: SignalSource;
  } = {},
): ShutdownController {
  const logger = options.logger ?? rootLogger.child('shutdown');
  const forceExitAfterMs = options.forceExitAfterMs ?? 10_000;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const signals = options.signals ?? process;

  let shuttingDown = false;
  let resolveOnce: (() => void) | undefined;
  const done = new Promise<void>((resolve) => {
    resolveOnce = resolve;
  });

  const onSignal = (signal: NodeJS.Signals): void => {
    void trigger(signal);
  };

  const trigger = async (signal: string): Promise<void> => {
    if (shuttingDown) return done;
    shuttingDown = true;
    logger.info('received shutdown signal', { signal });

    let timer: NodeJS.Timeout | undefined;
    if (forceExitAfterMs > 0) {
      timer = setTimeout(() => {
        logger.warn('graceful shutdown timed out, forcing exit');
        exit(1);
      }, forceExitAfterMs);
      timer.unref?.();
    }

    try {
      await instance.stop();
      logger.info('graceful shutdown finished');
      resolveOnce?.();
      exit(0);
    } catch (error) {
      logger.error('shutdown failed', { error });
      resolveOnce?.();
      exit(1);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  signals.on('SIGINT', onSignal);
  signals.on('SIGTERM', onSignal);

  return {
    trigger,
    get isShuttingDown() {
      return shuttingDown;
    },
  };
}

async function main(): Promise<void> {
  const env = getEnv();
  rootLogger.level = env.logLevel;
  const logger = createLogger({ scope: 'hub', level: env.logLevel });

  const instance = await startHub({ env, logger });
  installShutdownHandlers(instance, { logger: logger.child('shutdown') });
}

if (isEntryPoint()) {
  main().catch((error: unknown) => {
    rootLogger.error('fatal startup error', { error });
    process.exit(1);
  });
}