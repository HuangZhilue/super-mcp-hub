import express, { type Request, type RequestHandler, type Response, type Router } from 'express';
import { z } from 'zod';
import type { HubEnv } from '../../core/env.js';
import { rootLogger, type Logger } from '../../core/logger.js';
import {
  DEFAULT_SCOPE,
  OAuthStore,
  timingSafeStringEqual,
  verifyPkceS256,
  type OAuthClient,
  type VerifiedToken,
} from './oauth.store.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      oauthAuth?: VerifiedToken;
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Constants & Validation Helpers                                             */
/* -------------------------------------------------------------------------- */

export const GOOGLE_OAUTH_REDIRECT_REGEX =
  /^https:\/\/oauth-redirect[a-z0-9-]*\.googleusercontent\.com\//;

const GOOGLE_REDIRECT_HOSTNAME_REGEX =
  /^oauth-redirect[a-z0-9-]*\.googleusercontent\.com$/;

const PKCE_CHALLENGE_REGEX = /^[A-Za-z0-9_-]{43,128}$/;

export const DCR_RATE_LIMIT_MAX = 20;
export const DCR_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

export const AUTH_FAILURE_LIMIT_MAX = 10;
export const AUTH_FAILURE_WINDOW_MS = 5 * 60 * 1000;

/**
 * Validates that a `redirect_uri` matches Google's official Connected Apps
 * callback pattern or an explicitly configured local testing prefix.
 */
export function isAllowedRedirectUri(
  uri: string,
  extraPrefixes: readonly string[] = [],
): boolean {
  if (typeof uri !== 'string' || uri.trim() === '') {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }

  // RFC 6749 §3.1.2 forbids fragments and embedded credentials in redirect URIs.
  if (parsed.hash !== '' || parsed.username !== '' || parsed.password !== '') {
    return false;
  }

  if (
    GOOGLE_OAUTH_REDIRECT_REGEX.test(uri) &&
    parsed.protocol === 'https:' &&
    GOOGLE_REDIRECT_HOSTNAME_REGEX.test(parsed.hostname) &&
    parsed.port === ''
  ) {
    return true;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  for (const rawPrefix of extraPrefixes) {
    const prefix = rawPrefix.trim();
    if (prefix === '' || !uri.startsWith(prefix)) continue;
    try {
      const parsedPrefix = new URL(prefix);
      if (parsed.origin === parsedPrefix.origin) {
        return true;
      }
    } catch {
      continue;
    }
  }

  return false;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizePublicUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function getClientIp(req: Request): string {
  return req.ip ?? req.socket?.remoteAddress ?? 'unknown';
}

/* -------------------------------------------------------------------------- */
/* Sliding-Window IP Rate Limiter                                             */
/* -------------------------------------------------------------------------- */

export interface RateLimitResult {
  allowed: boolean;
  count: number;
  remaining: number;
  retryAfterSec: number;
}

export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly max: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(options: { max: number; windowMs: number; now?: () => number }) {
    this.max = options.max;
    this.windowMs = options.windowMs;
    this.now = options.now ?? (() => Date.now());
  }

  private prune(key: string, currentNow: number): number[] {
    const cutoff = currentNow - this.windowMs;
    const existing = this.hits.get(key);
    if (!existing || existing.length === 0) return [];
    const active = existing.filter((ts) => ts > cutoff);
    if (active.length === 0) {
      this.hits.delete(key);
    } else if (active.length !== existing.length) {
      this.hits.set(key, active);
    }
    return active;
  }

  private retryAfterFrom(timestamps: readonly number[], currentNow: number): number {
    const oldest = timestamps[0];
    if (oldest === undefined) return 1;
    const msLeft = Math.max(1_000, oldest + this.windowMs - currentNow);
    return Math.ceil(msLeft / 1000);
  }

  /** Checks and records a request hit; returns `allowed: false` once `max` is exceeded. */
  consume(key: string): RateLimitResult {
    const currentNow = this.now();
    const active = this.prune(key, currentNow);
    if (active.length >= this.max) {
      return {
        allowed: false,
        count: active.length,
        remaining: 0,
        retryAfterSec: this.retryAfterFrom(active, currentNow),
      };
    }

    const updated = [...active, currentNow];
    this.hits.set(key, updated);
    return {
      allowed: true,
      count: updated.length,
      remaining: Math.max(0, this.max - updated.length),
      retryAfterSec: 0,
    };
  }

  /** Checks whether `key` has already reached `max` recorded events without adding one. */
  isBlocked(key: string): RateLimitResult {
    const currentNow = this.now();
    const active = this.prune(key, currentNow);
    const blocked = active.length >= this.max;
    return {
      allowed: !blocked,
      count: active.length,
      remaining: Math.max(0, this.max - active.length),
      retryAfterSec: blocked ? this.retryAfterFrom(active, currentNow) : 0,
    };
  }

  /** Records a failure event; returns `allowed: false` as soon as `count >= max`. */
  recordFailure(key: string): RateLimitResult {
    const currentNow = this.now();
    const active = this.prune(key, currentNow);
    const updated = [...active, currentNow];
    this.hits.set(key, updated);
    const blocked = updated.length >= this.max;
    return {
      allowed: !blocked,
      count: updated.length,
      remaining: Math.max(0, this.max - updated.length),
      retryAfterSec: blocked ? this.retryAfterFrom(updated, currentNow) : 0,
    };
  }

  reset(key: string): void {
    this.hits.delete(key);
  }
}

/* -------------------------------------------------------------------------- */
/* Bearer Auth Middleware                                                     */
/* -------------------------------------------------------------------------- */

export interface RequireBearerAuthOptions {
  store: OAuthStore;
  hubPublicUrl: string;
}

export function requireBearerAuth(options: RequireBearerAuthOptions): RequestHandler {
  const publicUrl = normalizePublicUrl(options.hubPublicUrl);
  const wwwAuthenticate = `Bearer resource_metadata="${publicUrl}/.well-known/oauth-protected-resource"`;

  return (req, res, next) => {
    const rawAuth = req.headers.authorization;
    const header = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;

    if (typeof header !== 'string') {
      res
        .setHeader('WWW-Authenticate', wwwAuthenticate)
        .status(401)
        .json({ error: 'invalid_token', error_description: 'Missing Bearer access token' });
      return;
    }

    const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
    const token = match?.[1];
    if (!token) {
      res
        .setHeader('WWW-Authenticate', wwwAuthenticate)
        .status(401)
        .json({ error: 'invalid_token', error_description: 'Malformed Authorization header' });
      return;
    }

    const verified = options.store.verifyAccessToken(token);
    if (!verified) {
      res
        .setHeader('WWW-Authenticate', wwwAuthenticate)
        .status(401)
        .json({ error: 'invalid_token', error_description: 'Access token is invalid or expired' });
      return;
    }

    req.oauthAuth = verified;
    next();
  };
}

/* -------------------------------------------------------------------------- */
/* Schemas & Request Parsers                                                  */
/* -------------------------------------------------------------------------- */

const dcrRegisterSchema = z
  .object({
    client_name: z.string().max(200).optional(),
    redirect_uris: z.array(z.string().min(1)).min(1),
    token_endpoint_auth_method: z
      .enum(['none', 'client_secret_post', 'client_secret_basic'])
      .default('none'),
    grant_types: z.array(z.string().min(1)).optional(),
    response_types: z.array(z.string().min(1)).optional(),
  })
  .passthrough();

const authorizeParamsSchema = z.object({
  response_type: z.literal('code'),
  client_id: z.string().min(1),
  redirect_uri: z.string().min(1),
  code_challenge: z.string().regex(PKCE_CHALLENGE_REGEX, 'code_challenge must be valid S256 base64url'),
  code_challenge_method: z.literal('S256'),
  state: z.string().max(1024).optional(),
  scope: z.string().max(512).optional(),
  resource: z.string().max(512).optional(),
});

type AuthorizeParams = z.infer<typeof authorizeParamsSchema>;

function firstQueryString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

function extractAuthorizeInput(raw: Record<string, unknown>): Record<string, unknown> {
  return {
    response_type: firstQueryString(raw.response_type),
    client_id: firstQueryString(raw.client_id),
    redirect_uri: firstQueryString(raw.redirect_uri),
    code_challenge: firstQueryString(raw.code_challenge),
    code_challenge_method: firstQueryString(raw.code_challenge_method),
    state: firstQueryString(raw.state),
    scope: firstQueryString(raw.scope),
    resource: firstQueryString(raw.resource),
  };
}

interface ParsedBasicAuth {
  clientId: string;
  clientSecret: string;
}

function parseBasicAuthHeader(headerValue: string | string[] | undefined): {
  present: boolean;
  valid: boolean;
  credentials: ParsedBasicAuth | null;
} {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (raw === undefined || raw.trim() === '') {
    return { present: false, valid: true, credentials: null };
  }

  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(raw.trim());
  if (!match?.[1]) {
    return { present: true, valid: false, credentials: null };
  }

  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const colonIdx = decoded.indexOf(':');
  if (colonIdx <= 0) {
    return { present: true, valid: false, credentials: null };
  }

  const rawId = decoded.slice(0, colonIdx);
  const rawSecret = decoded.slice(colonIdx + 1);
  try {
    return {
      present: true,
      valid: true,
      credentials: {
        clientId: decodeURIComponent(rawId.replace(/\+/g, ' ')),
        clientSecret: decodeURIComponent(rawSecret.replace(/\+/g, ' ')),
      },
    };
  } catch {
    return { present: true, valid: false, credentials: null };
  }
}

function validateAuthorizeRequest(
  rawSource: Record<string, unknown>,
  store: OAuthStore,
  extraPrefixes: readonly string[],
):
  | { ok: true; params: AuthorizeParams; client: OAuthClient }
  | { ok: false; error: string; description: string } {
  const parsed = authorizeParamsSchema.safeParse(extractAuthorizeInput(rawSource));
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      ok: false,
      error: 'invalid_request',
      description: first ? `${first.path.join('.') || 'request'}: ${first.message}` : 'Invalid OAuth authorize parameters',
    };
  }

  const params = parsed.data;
  const client = store.findClient(params.client_id);
  if (!client) {
    return { ok: false, error: 'invalid_client', description: 'Unknown client_id' };
  }

  if (!isAllowedRedirectUri(params.redirect_uri, extraPrefixes)) {
    return { ok: false, error: 'invalid_request', description: 'redirect_uri is not in the allowed whitelist' };
  }

  if (client.source === 'dcr' && !client.redirectUris.includes(params.redirect_uri)) {
    return {
      ok: false,
      error: 'invalid_request',
      description: 'redirect_uri does not match the registered client redirect_uris',
    };
  }

  return { ok: true, params, client };
}

/* -------------------------------------------------------------------------- */
/* HTML Consent Page                                                          */
/* -------------------------------------------------------------------------- */

function renderAuthorizePage(input: {
  params: AuthorizeParams;
  client: OAuthClient;
  errorMessage?: string;
}): string {
  const { params, client, errorMessage } = input;
  const displayName = client.clientName.trim() !== '' ? client.clientName : client.clientId;
  let redirectOrigin = params.redirect_uri;
  try {
    redirectOrigin = new URL(params.redirect_uri).origin;
  } catch {
    /* keep raw string (still escaped below) */
  }
  const scopeText = params.scope && params.scope.trim() !== '' ? params.scope : DEFAULT_SCOPE;

  const hiddenField = (name: string, value: string | undefined): string =>
    value !== undefined
      ? `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}" />`
      : '';

  const errorBanner = errorMessage
    ? `<div class="error" role="alert">${escapeHtml(errorMessage)}</div>`
    : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Super MCP Hub — OAuth 授权确认</title>
  <style>
    :root { color-scheme: dark light; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f172a; color: #e2e8f0; padding: 16px; }
    .card { width: 100%; max-width: 440px; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; box-shadow: 0 20px 50px rgba(0, 0, 0, .4); }
    h1 { margin: 0 0 8px; font-size: 20px; color: #f8fafc; }
    .sub { margin: 0 0 18px; font-size: 13px; color: #94a3b8; }
    .meta { background: #0f172a; border: 1px solid #334155; border-radius: 8px; padding: 12px 14px; font-size: 13px; margin-bottom: 16px; }
    .row { display: flex; justify-content: space-between; gap: 12px; padding: 4px 0; }
    .label { color: #94a3b8; flex-shrink: 0; }
    .val { color: #e2e8f0; font-family: ui-monospace, Consolas, monospace; word-break: break-all; text-align: right; }
    .error { background: rgba(239, 68, 68, .15); border: 1px solid #ef4444; color: #fecaca; padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 14px; }
    label.field { display: block; font-size: 13px; color: #cbd5e1; margin-bottom: 6px; }
    input[type="password"] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 14px; }
    .actions { display: flex; gap: 10px; margin-top: 16px; }
    button { flex: 1; padding: 10px 14px; border-radius: 8px; border: 0; font-size: 14px; font-weight: 600; cursor: pointer; }
    button.approve { background: #2563eb; color: #fff; }
    button.deny { background: #334155; color: #e2e8f0; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Super MCP Hub 授权确认</h1>
    <p class="sub">请核对请求接入的应用信息，并输入主密码以签发访问令牌。</p>
    ${errorBanner}
    <div class="meta">
      <div class="row"><span class="label">客户端</span><span class="val">${escapeHtml(displayName)}</span></div>
      <div class="row"><span class="label">Client ID</span><span class="val">${escapeHtml(client.clientId)}</span></div>
      <div class="row"><span class="label">回调域</span><span class="val">${escapeHtml(redirectOrigin)}</span></div>
      <div class="row"><span class="label">权限范围</span><span class="val">${escapeHtml(scopeText)}</span></div>
    </div>
    <form method="post" action="/oauth/authorize" autocomplete="off">
      ${hiddenField('response_type', params.response_type)}
      ${hiddenField('client_id', params.client_id)}
      ${hiddenField('redirect_uri', params.redirect_uri)}
      ${hiddenField('code_challenge', params.code_challenge)}
      ${hiddenField('code_challenge_method', params.code_challenge_method)}
      ${hiddenField('state', params.state)}
      ${hiddenField('scope', params.scope)}
      ${hiddenField('resource', params.resource)}
      <label class="field" for="password">Hub 主密码（HUB_MASTER_PASSWORD）</label>
      <input id="password" name="password" type="password" autocomplete="current-password" autofocus />
      <div class="actions">
        <button class="deny" type="submit" name="decision" value="deny">拒绝授权</button>
        <button class="approve" type="submit" name="decision" value="approve">确认授权</button>
      </div>
    </form>
  </main>
</body>
</html>`;
}

function sendAuthorizeHtml(res: Response, status: number, html: string): void {
  res
    .status(status)
    .setHeader('Content-Type', 'text/html; charset=utf-8')
    .setHeader('Cache-Control', 'no-store')
    .setHeader('Pragma', 'no-cache')
    .setHeader('X-Frame-Options', 'DENY')
    .setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    )
    .send(html);
}

/* -------------------------------------------------------------------------- */
/* Router Factory                                                             */
/* -------------------------------------------------------------------------- */

export interface OAuthRouterOptions {
  store: OAuthStore;
  env: Pick<HubEnv, 'hubPublicUrl' | 'hubMasterPassword' | 'oauthExtraRedirectPrefixes'>;
  logger?: Logger;
  now?: () => number;
}

export function createOAuthRouter(options: OAuthRouterOptions): Router {
  const router = express.Router();
  const logger = (options.logger ?? rootLogger).child('oauth');
  const publicUrl = normalizePublicUrl(options.env.hubPublicUrl);
  const { store, env } = options;

  // Explicitly mount body parsers so this router works both standalone and inside createGatewayApp.
  router.use(express.urlencoded({ extended: true, limit: '1mb' }));
  router.use(express.json({ limit: '1mb' }));

  const dcrLimiter = new SlidingWindowRateLimiter({
    max: DCR_RATE_LIMIT_MAX,
    windowMs: DCR_RATE_LIMIT_WINDOW_MS,
    now: options.now,
  });

  const authFailureLimiter = new SlidingWindowRateLimiter({
    max: AUTH_FAILURE_LIMIT_MAX,
    windowMs: AUTH_FAILURE_WINDOW_MS,
    now: options.now,
  });

  /* ── RFC 9728 Protected Resource Metadata (dual paths) ── */
  const protectedResourceMetadata = {
    resource: `${publicUrl}/mcp`,
    authorization_servers: [publicUrl],
    bearer_methods_supported: ['header'],
    scopes_supported: [DEFAULT_SCOPE],
  };

  router.get('/.well-known/oauth-protected-resource', (_req, res) => {
    res.status(200).json(protectedResourceMetadata);
  });

  router.get('/.well-known/oauth-protected-resource/mcp', (_req, res) => {
    res.status(200).json(protectedResourceMetadata);
  });

  /* ── RFC 8414 Authorization Server Metadata ── */
  router.get('/.well-known/oauth-authorization-server', (_req, res) => {
    res.status(200).json({
      issuer: publicUrl,
      authorization_endpoint: `${publicUrl}/oauth/authorize`,
      token_endpoint: `${publicUrl}/oauth/token`,
      registration_endpoint: `${publicUrl}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: [
        'none',
        'client_secret_post',
        'client_secret_basic',
      ],
      scopes_supported: [DEFAULT_SCOPE],
    });
  });

  /* ── RFC 7591 Dynamic Client Registration (DCR) ── */
  router.post('/oauth/register', (req, res) => {
    const ip = getClientIp(req);
    const rate = dcrLimiter.consume(ip);
    if (!rate.allowed) {
      logger.warn('DCR rate limit exceeded', { ip });
      res
        .setHeader('Retry-After', String(rate.retryAfterSec))
        .status(429)
        .json({
          error: 'too_many_requests',
          error_description: 'Dynamic client registration rate limit exceeded',
        });
      return;
    }

    const parsed = dcrRegisterSchema.safeParse(req.body);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      res.status(400).json({
        error: 'invalid_client_metadata',
        error_description: first
          ? `${first.path.join('.') || 'body'}: ${first.message}`
          : 'Invalid client registration payload',
      });
      return;
    }

    const data = parsed.data;
    for (const uri of data.redirect_uris) {
      if (!isAllowedRedirectUri(uri, env.oauthExtraRedirectPrefixes)) {
        logger.warn('rejected DCR redirect_uri', { ip, uri });
        res.status(400).json({
          error: 'invalid_redirect_uri',
          error_description: `redirect_uri is not allowed: ${uri}`,
        });
        return;
      }
    }

    if (
      data.grant_types &&
      !data.grant_types.includes('authorization_code')
    ) {
      res.status(400).json({
        error: 'invalid_client_metadata',
        error_description: 'grant_types must include authorization_code',
      });
      return;
    }

    if (data.response_types && !data.response_types.includes('code')) {
      res.status(400).json({
        error: 'invalid_client_metadata',
        error_description: 'response_types must include code',
      });
      return;
    }

    const client = store.registerDynamicClient({
      clientName: data.client_name ?? '',
      redirectUris: data.redirect_uris,
      tokenEndpointAuthMethod: data.token_endpoint_auth_method,
      grantTypes: data.grant_types ?? ['authorization_code', 'refresh_token'],
      metadata: {
        ...(typeof data.scope === 'string' ? { scope: data.scope } : {}),
        ...(typeof data.software_id === 'string' ? { software_id: data.software_id } : {}),
      },
    });

    logger.info('registered dynamic OAuth client', {
      clientId: client.clientId,
      authMethod: client.tokenEndpointAuthMethod,
      ip,
    });

    res
      .setHeader('Cache-Control', 'no-store')
      .setHeader('Pragma', 'no-cache')
      .status(201)
      .json({
        client_id: client.clientId,
        client_id_issued_at: Math.floor(client.createdAt / 1000),
        ...(client.clientSecret !== null
          ? { client_secret: client.clientSecret, client_secret_expires_at: 0 }
          : {}),
        client_name: client.clientName,
        redirect_uris: client.redirectUris,
        grant_types: client.grantTypes,
        response_types: ['code'],
        token_endpoint_auth_method: client.tokenEndpointAuthMethod,
      });
  });

  /* ── OAuth 2.1 Authorization Endpoint (GET consent + POST submit) ── */
  router.get('/oauth/authorize', (req, res) => {
    const validated = validateAuthorizeRequest(
      req.query as Record<string, unknown>,
      store,
      env.oauthExtraRedirectPrefixes,
    );
    if (!validated.ok) {
      res.status(400).json({ error: validated.error, error_description: validated.description });
      return;
    }

    if (!env.hubMasterPassword) {
      res.status(503).json({
        error: 'server_error',
        error_description: 'HUB_MASTER_PASSWORD is not configured',
      });
      return;
    }

    sendAuthorizeHtml(
      res,
      200,
      renderAuthorizePage({ params: validated.params, client: validated.client }),
    );
  });

  router.post('/oauth/authorize', (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const validated = validateAuthorizeRequest(body, store, env.oauthExtraRedirectPrefixes);
    if (!validated.ok) {
      res.status(400).json({ error: validated.error, error_description: validated.description });
      return;
    }

    const { params, client } = validated;
    const decision = typeof body.decision === 'string' ? body.decision : 'approve';
    if (decision === 'deny') {
      const target = new URL(params.redirect_uri);
      target.searchParams.set('error', 'access_denied');
      if (params.state !== undefined) {
        target.searchParams.set('state', params.state);
      }
      res
        .setHeader('Cache-Control', 'no-store')
        .setHeader('Pragma', 'no-cache')
        .redirect(302, target.toString());
      return;
    }

    if (!env.hubMasterPassword) {
      res.status(503).json({
        error: 'server_error',
        error_description: 'HUB_MASTER_PASSWORD is not configured',
      });
      return;
    }

    const ip = getClientIp(req);
    const preCheck = authFailureLimiter.isBlocked(ip);
    if (!preCheck.allowed) {
      res
        .setHeader('Retry-After', String(preCheck.retryAfterSec))
        .status(429)
        .json({
          error: 'too_many_requests',
          error_description: 'Too many failed authorization attempts; try again later',
        });
      return;
    }

    const submittedPassword =
      typeof body.password === 'string'
        ? body.password
        : typeof body.master_password === 'string'
          ? body.master_password
          : '';

    if (!timingSafeStringEqual(submittedPassword, env.hubMasterPassword)) {
      const failure = authFailureLimiter.recordFailure(ip);
      logger.warn('failed master password attempt on /oauth/authorize', {
        ip,
        clientId: client.clientId,
        attempts: failure.count,
      });

      if (!failure.allowed) {
        res
          .setHeader('Retry-After', String(failure.retryAfterSec))
          .status(429)
          .json({
            error: 'too_many_requests',
            error_description: 'Too many failed authorization attempts; try again later',
          });
        return;
      }

      sendAuthorizeHtml(
        res,
        401,
        renderAuthorizePage({
          params,
          client,
          errorMessage: '主密码错误，请重新输入。',
        }),
      );
      return;
    }

    authFailureLimiter.reset(ip);
    store.touchClient(client.clientId);

    const authCode = store.saveAuthCode({
      clientId: client.clientId,
      redirectUri: params.redirect_uri,
      codeChallenge: params.code_challenge,
      codeChallengeMethod: 'S256',
      scope: params.scope,
      resource: params.resource ?? null,
    });

    const target = new URL(params.redirect_uri);
    target.searchParams.set('code', authCode.code);
    if (params.state !== undefined) {
      target.searchParams.set('state', params.state);
    }

    logger.info('issued OAuth authorization code', {
      clientId: client.clientId,
      source: client.source,
    });

    res
      .setHeader('Cache-Control', 'no-store')
      .setHeader('Pragma', 'no-cache')
      .redirect(302, target.toString());
  });

  /* ── OAuth 2.1 Token Endpoint ── */
  router.post('/oauth/token', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const basic = parseBasicAuthHeader(req.headers.authorization);
    if (!basic.valid) {
      res.status(401).json({
        error: 'invalid_client',
        error_description: 'Malformed Basic Authorization header',
      });
      return;
    }

    const bodyClientId = typeof body.client_id === 'string' ? body.client_id : undefined;
    const bodyClientSecret = typeof body.client_secret === 'string' ? body.client_secret : undefined;

    if (basic.present && bodyClientSecret !== undefined) {
      res.status(400).json({
        error: 'invalid_request',
        error_description: 'Multiple client authentication methods used',
      });
      return;
    }

    if (basic.credentials && bodyClientId !== undefined && basic.credentials.clientId !== bodyClientId) {
      res.status(400).json({
        error: 'invalid_request',
        error_description: 'client_id mismatch between Authorization header and request body',
      });
      return;
    }

    const clientId = basic.credentials?.clientId ?? bodyClientId;
    if (!clientId) {
      res.status(401).json({
        error: 'invalid_client',
        error_description: 'Missing client_id',
      });
      return;
    }

    const client = store.findClient(clientId);
    if (!client) {
      res.status(401).json({
        error: 'invalid_client',
        error_description: 'Unknown client',
      });
      return;
    }

    const authOk = authenticateTokenClient(client, basic.credentials, bodyClientSecret);
    if (!authOk) {
      res.status(401).json({
        error: 'invalid_client',
        error_description: 'Client authentication failed',
      });
      return;
    }

    const grantType = typeof body.grant_type === 'string' ? body.grant_type : '';

    if (grantType === 'authorization_code') {
      const code = typeof body.code === 'string' ? body.code : '';
      const redirectUri = typeof body.redirect_uri === 'string' ? body.redirect_uri : '';
      const codeVerifier = typeof body.code_verifier === 'string' ? body.code_verifier : '';

      if (!code || !redirectUri || !codeVerifier) {
        res.status(400).json({
          error: 'invalid_request',
          error_description: 'code, redirect_uri, and code_verifier are required',
        });
        return;
      }

      if (
        !isAllowedRedirectUri(redirectUri, env.oauthExtraRedirectPrefixes) ||
        (client.source === 'dcr' && !client.redirectUris.includes(redirectUri))
      ) {
        res.status(400).json({
          error: 'invalid_grant',
          error_description: 'redirect_uri is invalid for this client',
        });
        return;
      }

      const record = store.consumeAuthCode(code);
      if (!record) {
        res.status(400).json({
          error: 'invalid_grant',
          error_description: 'Authorization code is invalid, expired, or already used',
        });
        return;
      }

      if (
        record.clientId !== client.clientId ||
        record.redirectUri !== redirectUri ||
        record.codeChallengeMethod !== 'S256' ||
        !verifyPkceS256(codeVerifier, record.codeChallenge)
      ) {
        res.status(400).json({
          error: 'invalid_grant',
          error_description: 'Authorization code binding or PKCE verification failed',
        });
        return;
      }

      const pair = store.issueInitialTokens(client.clientId, {
        scope: record.scope,
        profile: record.profile,
      });

      logger.info('issued initial OAuth tokens', { clientId: client.clientId, source: client.source });

      res.status(200).json({
        access_token: pair.accessToken,
        token_type: pair.tokenType,
        expires_in: pair.expiresIn,
        refresh_token: pair.refreshToken,
        scope: pair.scope,
      });
      return;
    }

    if (grantType === 'refresh_token') {
      const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token : '';
      if (!refreshToken) {
        res.status(400).json({
          error: 'invalid_request',
          error_description: 'refresh_token is required',
        });
        return;
      }

      const pair = store.refreshAccessToken(refreshToken, client.clientId);
      if (!pair) {
        res.status(400).json({
          error: 'invalid_grant',
          error_description: 'refresh_token is invalid, revoked, expired, or belongs to another client',
        });
        return;
      }

      logger.info('refreshed OAuth access token (persistent refresh_token kept)', {
        clientId: client.clientId,
      });

      res.status(200).json({
        access_token: pair.accessToken,
        token_type: pair.tokenType,
        expires_in: pair.expiresIn,
        refresh_token: pair.refreshToken,
        scope: pair.scope,
      });
      return;
    }

    res.status(400).json({
      error: 'unsupported_grant_type',
      error_description: `Unsupported grant_type: ${grantType || '(missing)'}`,
    });
  });

  return router;
}

function authenticateTokenClient(
  client: OAuthClient,
  basic: ParsedBasicAuth | null,
  bodySecret: string | undefined,
): boolean {
  if (client.source === 'static') {
    if (!client.clientSecret) return false;
    const presented = basic?.clientSecret ?? bodySecret;
    if (presented === undefined) return false;
    return timingSafeStringEqual(presented, client.clientSecret);
  }

  switch (client.tokenEndpointAuthMethod) {
    case 'none':
      return basic === null && (bodySecret === undefined || bodySecret === '');
    case 'client_secret_basic':
      return (
        basic !== null &&
        client.clientSecret !== null &&
        timingSafeStringEqual(basic.clientSecret, client.clientSecret)
      );
    case 'client_secret_post':
      return (
        basic === null &&
        bodySecret !== undefined &&
        client.clientSecret !== null &&
        timingSafeStringEqual(bodySecret, client.clientSecret)
      );
  }
}
