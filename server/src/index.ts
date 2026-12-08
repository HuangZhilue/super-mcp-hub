import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { AuditService } from './core/audit.service.js';
import { getEnv, type HubEnv } from './core/env.js';
import { ConfigStore, getConfigStore, type HubConfig } from './core/config.store.js';
import { HubDatabase, getDb, type HubDatabase as HubDatabaseType } from './core/db.js';
import { createLogger, rootLogger, type Logger } from './core/logger.js';
import { createMcpGatewayRouter } from './modules/gateway/mcp-gateway.router.js';
import { ToolRegistryService } from './modules/gateway/tool-registry.service.js';
import { McpPoolService } from './modules/mcp-pool/mcp-pool.service.js';
import { createOAuthRouter } from './modules/oauth/oauth.router.js';
import { OAuthStore } from './modules/oauth/oauth.store.js';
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

export interface AppDependencies {
  config?: HubConfig;
  configStore?: ConfigStore;
  db?: HubDatabaseType;
  oauthStore?: OAuthStore;
  auditService?: AuditService;
  skillsService?: SkillsService;
  mcpPool?: McpPoolService;
  toolRegistry?: ToolRegistryService;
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
  const toolRegistry =
    role === 'gateway'
      ? (deps.toolRegistry ??
        new ToolRegistryService(
          {
            getConfig,
            env,
            logger: logger.child('tools'),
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
    res.status(500).json({ error: 'internal_error', message });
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
 * Loopback-only Admin app (port 3334): `/api/admin/*` and, from Phase 6, the
 * Vue console. This app is never reachable through FRP.
 */
export function createAdminApp(deps: AppDependencies = {}): Express {
  const resolved = resolveDeps(deps, 'admin');
  const app = express();
  applyCommonMiddleware(app);

  app.get('/health', (_req, res) => {
    res.status(200).json(healthPayload('admin', resolved, Math.round(process.uptime())));
  });

  app.use('/api/admin', (req, res) => {
    res.status(404).json({ error: 'not_found', message: `no admin route for ${req.method} ${req.path}` });
  });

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
  const toolRegistry =
    options.toolRegistry ??
    new ToolRegistryService(
      {
        getConfig,
        env,
        logger: logger.child('tools'),
      },
      {
        auditService,
        skillsService,
        mcpPool,
      },
    );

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
    logger,
  });

  const gatewayHost = options.gatewayHost ?? '127.0.0.1';
  const adminHost = options.adminHost ?? '127.0.0.1';

  if (adminHost !== '127.0.0.1' && adminHost !== '::1' && adminHost !== 'localhost') {
    throw new Error(`ADMIN_PORT must bind to loopback, refusing host "${adminHost}"`);
  }

  const gatewayServer = await listen(gatewayApp, env.gatewayPort, gatewayHost);
  let adminServer: Server;
  try {
    adminServer = await listen(adminApp, env.adminPort, adminHost);
  } catch (error) {
    await closeServer(gatewayServer);
    throw error;
  }

  logger.info('gateway listening', {
    url: `http://${gatewayHost}:${env.gatewayPort}`,
    publicUrl: env.hubPublicUrl,
  });
  logger.info('admin listening (loopback only)', { url: `http://${adminHost}:${env.adminPort}` });

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    logger.info('shutting down');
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