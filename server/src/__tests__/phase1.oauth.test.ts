import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';

import { ConfigStore, createDefaultConfig } from '../core/config.store.js';
import { HubDatabase, type OAuthTokenRow } from '../core/db.js';
import { parseEnv } from '../core/env.js';
import { createLogger } from '../core/logger.js';
import { createAdminApp, createGatewayApp } from '../index.js';
import {
  createOAuthRouter,
  isAllowedRedirectUri,
  requireBearerAuth,
} from '../modules/oauth/oauth.router.js';
import {
  ACCESS_TOKEN_TTL_MS,
  AUTH_CODE_TTL_MS,
  MAX_DCR_CLIENTS,
  OAuthStore,
  REFRESH_TOKEN_TTL_MS,
} from '../modules/oauth/oauth.store.js';

/* -------------------------------------------------------------------------- */
/* Test scaffolding                                                           */
/* -------------------------------------------------------------------------- */

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hub-p1-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort on Windows */
    }
  }
});

const silentLogger = createLogger({ level: 'error', sink: () => {} });

const TEST_MASTER_PASSWORD = 'master-password-0123456789';
const TEST_STATIC_CLIENT_ID = 'static-gemini-client';
const TEST_STATIC_CLIENT_SECRET = 'static-gemini-secret-xyz';
const GOOGLE_CALLBACK = 'https://oauth-redirect.googleusercontent.com/r/abc123';

function createTestEnv(overrides: Record<string, string | undefined> = {}) {
  const raw: Record<string, string> = {
    NODE_ENV: 'test',
    HUB_PUBLIC_URL: 'https://mcp.example.com',
    GATEWAY_PORT: '3333',
    ADMIN_PORT: '3334',
    OAUTH_CLIENT_ID: TEST_STATIC_CLIENT_ID,
    OAUTH_CLIENT_SECRET: TEST_STATIC_CLIENT_SECRET,
    HUB_MASTER_PASSWORD: TEST_MASTER_PASSWORD,
    OAUTH_EXTRA_REDIRECT_PREFIXES: 'http://127.0.0.1:8976/',
    DATA_DIR: './data',
    CONFIG_PATH: './config/hub.config.json',
    LOG_LEVEL: 'error',
  };

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete raw[key];
    } else {
      raw[key] = value;
    }
  }
  return parseEnv(raw);
}

function makePkcePair(seed = 'pkce-verifier-seed-0123456789abcdef0123456789abcdef') {
  const verifier = Buffer.from(seed).toString('base64url').padEnd(43, 'A').slice(0, 64);
  const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return { verifier, challenge };
}

function createGatewayContext(options: {
  dbPath?: string;
  now?: () => number;
  envOverrides?: Record<string, string | undefined>;
} = {}) {
  const dir = makeTempDir('ctx');
  const dbPath = options.dbPath ?? path.join(dir, 'hub.sqlite');
  const db = new HubDatabase({ dbPath });
  const env = createTestEnv(options.envOverrides);
  const config = createDefaultConfig({ publicBaseUrl: env.hubPublicUrl });
  const configStore = new ConfigStore({ configPath: path.join(dir, 'hub.config.json') });
  const store = new OAuthStore({ db, env, now: options.now });

  const gateway = createGatewayApp({
    env,
    config,
    configStore,
    db,
    oauthStore: store,
    logger: silentLogger,
    now: options.now,
  });

  const admin = createAdminApp({
    env,
    config,
    configStore,
    db,
    oauthStore: store,
    logger: silentLogger,
  });

  return { dir, dbPath, db, env, store, gateway, admin };
}

function basicAuthHeader(clientId: string, clientSecret: string): string {
  const encoded = Buffer.from(
    `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`,
    'utf8',
  ).toString('base64');
  return `Basic ${encoded}`;
}

/* -------------------------------------------------------------------------- */
/* Discovery Metadata (RFC 9728 + RFC 8414)                                   */
/* -------------------------------------------------------------------------- */

describe('Phase 1 — OAuth 2.1 Discovery Metadata', () => {
  it('serves identical RFC 9728 PRM on both paths and RFC 8414 with registration_endpoint', async () => {
    const ctx = createGatewayContext();
    try {
      const prmRoot = await request(ctx.gateway)
        .get('/.well-known/oauth-protected-resource')
        .expect(200);
      const prmMcp = await request(ctx.gateway)
        .get('/.well-known/oauth-protected-resource/mcp')
        .expect(200);

      expect(prmRoot.body).toEqual({
        resource: 'https://mcp.example.com/mcp',
        authorization_servers: ['https://mcp.example.com'],
        bearer_methods_supported: ['header'],
        scopes_supported: ['mcp:tools'],
      });
      expect(prmMcp.body).toEqual(prmRoot.body);

      const asMeta = await request(ctx.gateway)
        .get('/.well-known/oauth-authorization-server')
        .expect(200);

      expect(asMeta.body).toMatchObject({
        issuer: 'https://mcp.example.com',
        authorization_endpoint: 'https://mcp.example.com/oauth/authorize',
        token_endpoint: 'https://mcp.example.com/oauth/token',
        registration_endpoint: 'https://mcp.example.com/oauth/register',
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
        scopes_supported: ['mcp:tools'],
      });
    } finally {
      ctx.db.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* RFC 7591 Dynamic Client Registration (DCR)                                 */
/* -------------------------------------------------------------------------- */

describe('Phase 1 — Dynamic Client Registration (DCR)', () => {
  it('validates redirect_uris strictly against Google whitelist and extra prefixes', () => {
    expect(isAllowedRedirectUri('https://oauth-redirect.googleusercontent.com/r/abc')).toBe(true);
    expect(isAllowedRedirectUri('https://oauth-redirect-us.googleusercontent.com/r/abc')).toBe(true);
    expect(isAllowedRedirectUri('http://127.0.0.1:8976/callback', ['http://127.0.0.1:8976/'])).toBe(true);

    expect(isAllowedRedirectUri('https://evil.com/cb')).toBe(false);
    expect(isAllowedRedirectUri('https://oauth-redirect.googleusercontent.com.evil.com/r/x')).toBe(false);
    expect(isAllowedRedirectUri('https://oauth-redirect.googleusercontent.com@evil.com/r/x')).toBe(false);
    expect(isAllowedRedirectUri('http://oauth-redirect.googleusercontent.com/r/x')).toBe(false);
    expect(isAllowedRedirectUri('https://oauth-redirect.googleusercontent.com/r/x#frag')).toBe(false);
    expect(isAllowedRedirectUri('http://127.0.0.1:8976.evil.com/cb', ['http://127.0.0.1:8976'])).toBe(false);
  });

  it('registers valid Google & extra-prefix clients (201) and rejects disallowed callbacks (400)', async () => {
    const ctx = createGatewayContext();
    try {
      const publicClientRes = await request(ctx.gateway)
        .post('/oauth/register')
        .send({
          client_name: 'Gemini Public',
          redirect_uris: [GOOGLE_CALLBACK],
          token_endpoint_auth_method: 'none',
        })
        .expect(201);

      expect(publicClientRes.body.client_id).toMatch(/^dcr_/);
      expect(publicClientRes.body.client_secret).toBeUndefined();
      expect(publicClientRes.body.token_endpoint_auth_method).toBe('none');
      expect(publicClientRes.body.redirect_uris).toEqual([GOOGLE_CALLBACK]);

      const confidentialRes = await request(ctx.gateway)
        .post('/oauth/register')
        .send({
          client_name: 'Local Test Tool',
          redirect_uris: ['http://127.0.0.1:8976/cb'],
          token_endpoint_auth_method: 'client_secret_post',
        })
        .expect(201);

      expect(confidentialRes.body.client_id).toMatch(/^dcr_/);
      expect(typeof confidentialRes.body.client_secret).toBe('string');
      expect(confidentialRes.body.client_secret.length).toBeGreaterThanOrEqual(24);
      expect(confidentialRes.body.client_secret_expires_at).toBe(0);

      for (const badUri of [
        'https://evil.com/cb',
        'https://oauth-redirect.googleusercontent.com.evil.com/r/x',
        'https://oauth-redirect.googleusercontent.com/r/x#hash',
      ]) {
        const badRes = await request(ctx.gateway)
          .post('/oauth/register')
          .send({
            client_name: 'Evil',
            redirect_uris: [badUri],
          })
          .expect(400);
        expect(badRes.body.error).toBe('invalid_redirect_uri');
      }
    } finally {
      ctx.db.close();
    }
  });

  it('caps DCR clients at 50 via LRU eviction and revokes evicted client tokens', () => {
    let nowMs = 1_700_000_000_000;
    const ctx = createGatewayContext({ now: () => nowMs });
    try {
      const registered: string[] = [];
      let victimToken: ReturnType<OAuthStore['issueInitialTokens']> | undefined;
      for (let i = 0; i < MAX_DCR_CLIENTS; i += 1) {
        nowMs += 1_000;
        const client = ctx.store.registerDynamicClient({
          clientName: `Client ${i}`,
          redirectUris: [`https://oauth-redirect.googleusercontent.com/r/${i}`],
        });
        registered.push(client.clientId);
        if (i === 1) {
          victimToken = ctx.store.issueInitialTokens(client.clientId);
        }
      }

      // Touch the oldest client (index 0) so index 1 becomes the LRU victim.
      nowMs += 1_000;
      const firstId = registered[0]!;
      const secondId = registered[1]!;
      expect(ctx.store.verifyAccessToken(victimToken!.accessToken)).not.toBeNull();

      nowMs += 1_000;
      ctx.store.touchClient(firstId);

      // Register client #51 -> should evict secondId while preserving firstId.
      nowMs += 1_000;
      const newest = ctx.store.registerDynamicClient({
        clientName: 'Client 51',
        redirectUris: ['https://oauth-redirect.googleusercontent.com/r/51'],
      });

      expect(ctx.store.listDcrClients()).toHaveLength(MAX_DCR_CLIENTS);
      expect(ctx.store.findClient(firstId)).not.toBeNull();
      expect(ctx.store.findClient(secondId)).toBeNull();
      expect(ctx.store.findClient(newest.clientId)).not.toBeNull();
      expect(ctx.store.verifyAccessToken(victimToken!.accessToken)).toBeNull();
    } finally {
      ctx.db.close();
    }
  });

  it('rate-limits /oauth/register at 20 requests/hour per IP', async () => {
    let nowMs = 1_700_000_000_000;
    const ctx = createGatewayContext({ now: () => nowMs });
    try {
      for (let i = 0; i < 20; i += 1) {
        await request(ctx.gateway)
          .post('/oauth/register')
          .send({ redirect_uris: [GOOGLE_CALLBACK] })
          .expect(201);
      }

      const limited = await request(ctx.gateway)
        .post('/oauth/register')
        .send({ redirect_uris: [GOOGLE_CALLBACK] })
        .expect(429);
      expect(limited.body.error).toBe('too_many_requests');
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);

      // Advancing clock past 1 hour restores quota.
      nowMs += 60 * 60 * 1000 + 1;
      await request(ctx.gateway)
        .post('/oauth/register')
        .send({ redirect_uris: [GOOGLE_CALLBACK] })
        .expect(201);
    } finally {
      ctx.db.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Authorization Endpoint, Consent HTML, & Brute-Force Rate Limit             */
/* -------------------------------------------------------------------------- */

describe('Phase 1 — /oauth/authorize Consent Page & Security', () => {
  it('escapes HTML parameters, enforces S256 & DCR redirect matching, and handles deny', async () => {
    const ctx = createGatewayContext();
    try {
      const xssName = '<script>alert("xss")</script>';
      const reg = await request(ctx.gateway)
        .post('/oauth/register')
        .send({
          client_name: xssName,
          redirect_uris: [GOOGLE_CALLBACK],
          token_endpoint_auth_method: 'none',
        })
        .expect(201);

      const clientId = reg.body.client_id as string;
      const pkce = makePkcePair();

      const page = await request(ctx.gateway)
        .get('/oauth/authorize')
        .query({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: GOOGLE_CALLBACK,
          code_challenge: pkce.challenge,
          code_challenge_method: 'S256',
          state: '"><img src=x onerror=alert(1)>',
        })
        .expect(200);

      expect(page.headers['content-type']).toMatch(/text\/html/);
      expect(page.headers['x-frame-options']).toBe('DENY');
      expect(page.headers['content-security-policy']).not.toContain('form-action');
      expect(page.text).toContain('Super MCP Hub 授权确认');
      expect(page.text).not.toContain('<script>');
      expect(page.text).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
      expect(page.text).toContain('&quot;&gt;&lt;img src=x onerror=alert(1)&gt;');

      // Unknown client -> 400
      await request(ctx.gateway)
        .get('/oauth/authorize')
        .query({
          response_type: 'code',
          client_id: 'nonexistent',
          redirect_uri: GOOGLE_CALLBACK,
          code_challenge: pkce.challenge,
          code_challenge_method: 'S256',
        })
        .expect(400);

      // Non-S256 -> 400
      await request(ctx.gateway)
        .get('/oauth/authorize')
        .query({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: GOOGLE_CALLBACK,
          code_challenge: pkce.challenge,
          code_challenge_method: 'plain',
        })
        .expect(400);

      // DCR client using another Google redirect URI not in its registered list -> 400
      await request(ctx.gateway)
        .get('/oauth/authorize')
        .query({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: 'https://oauth-redirect.googleusercontent.com/r/other',
          code_challenge: pkce.challenge,
          code_challenge_method: 'S256',
        })
        .expect(400);

      // User clicks deny -> 302 with error=access_denied
      const denyRes = await request(ctx.gateway)
        .post('/oauth/authorize')
        .type('form')
        .send({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: GOOGLE_CALLBACK,
          code_challenge: pkce.challenge,
          code_challenge_method: 'S256',
          state: 'st-deny',
          decision: 'deny',
        })
        .expect(302);

      const denyRedirect = new URL(denyRes.headers.location as string);
      expect(denyRedirect.searchParams.get('error')).toBe('access_denied');
      expect(denyRedirect.searchParams.get('state')).toBe('st-deny');
    } finally {
      ctx.db.close();
    }
  });

  it('rejects wrong master password (401) and locks IP with 429 on 10 failures in 5 min', async () => {
    let nowMs = 1_700_000_000_000;
    const ctx = createGatewayContext({ now: () => nowMs });
    try {
      const pkce = makePkcePair();
      const baseForm = {
        response_type: 'code',
        client_id: TEST_STATIC_CLIENT_ID,
        redirect_uri: GOOGLE_CALLBACK,
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
        decision: 'approve',
        password: 'wrong-password-attempt',
      };

      for (let i = 1; i <= 9; i += 1) {
        const res = await request(ctx.gateway)
          .post('/oauth/authorize')
          .type('form')
          .send(baseForm)
          .expect(401);
        expect(res.text).toContain('主密码错误');
      }

      // 10th failure triggers 429
      const tenth = await request(ctx.gateway)
        .post('/oauth/authorize')
        .type('form')
        .send(baseForm)
        .expect(429);
      expect(tenth.body.error).toBe('too_many_requests');
      expect(Number(tenth.headers['retry-after'])).toBeGreaterThan(0);

      // Even the correct password is blocked while inside the 5-minute window
      await request(ctx.gateway)
        .post('/oauth/authorize')
        .type('form')
        .send({ ...baseForm, password: TEST_MASTER_PASSWORD })
        .expect(429);

      // After 5 minutes, correct password succeeds
      nowMs += 5 * 60 * 1000 + 1;
      const okRes = await request(ctx.gateway)
        .post('/oauth/authorize')
        .type('form')
        .send({ ...baseForm, password: TEST_MASTER_PASSWORD })
        .expect(302);
      expect(new URL(okRes.headers.location as string).searchParams.get('code')).toBeTruthy();
    } finally {
      ctx.db.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Full Authorize -> Code -> Token Flows (Static & DCR)                       */
/* -------------------------------------------------------------------------- */

describe('Phase 1 — End-to-End OAuth Flows & PKCE', () => {
  async function authorizeForCode(
    gateway: ReturnType<typeof createGatewayApp>,
    params: {
      clientId: string;
      redirectUri: string;
      codeChallenge: string;
      state?: string;
    },
  ): Promise<string> {
    const res = await request(gateway)
      .post('/oauth/authorize')
      .type('form')
      .send({
        response_type: 'code',
        client_id: params.clientId,
        redirect_uri: params.redirectUri,
        code_challenge: params.codeChallenge,
        code_challenge_method: 'S256',
        state: params.state ?? 'state-1',
        password: TEST_MASTER_PASSWORD,
        decision: 'approve',
      })
      .expect(302);

    const loc = new URL(res.headers.location as string);
    expect(loc.searchParams.get('state')).toBe(params.state ?? 'state-1');
    const code = loc.searchParams.get('code');
    expect(code).toBeTruthy();
    return code!;
  }

  it('completes static client flow with HTTP Basic Auth and blocks code replay & wrong PKCE', async () => {
    const ctx = createGatewayContext();
    try {
      const pkce = makePkcePair('static-basic-flow-verifier-01234567890123456789');
      const code = await authorizeForCode(ctx.gateway, {
        clientId: TEST_STATIC_CLIENT_ID,
        redirectUri: GOOGLE_CALLBACK,
        codeChallenge: pkce.challenge,
      });

      // Wrong PKCE verifier -> 400 invalid_grant (code is consumed on attempt)
      const wrongPkceCode = await authorizeForCode(ctx.gateway, {
        clientId: TEST_STATIC_CLIENT_ID,
        redirectUri: GOOGLE_CALLBACK,
        codeChallenge: pkce.challenge,
      });
      const badPkceRes = await request(ctx.gateway)
        .post('/oauth/token')
        .set('Authorization', basicAuthHeader(TEST_STATIC_CLIENT_ID, TEST_STATIC_CLIENT_SECRET))
        .type('form')
        .send({
          grant_type: 'authorization_code',
          code: wrongPkceCode,
          redirect_uri: GOOGLE_CALLBACK,
          code_verifier: 'wrong-verifier-0123456789012345678901234567890123456789',
        })
        .expect(400);
      expect(badPkceRes.body.error).toBe('invalid_grant');

      // Valid Basic Auth token exchange
      const tokenRes = await request(ctx.gateway)
        .post('/oauth/token')
        .set('Authorization', basicAuthHeader(TEST_STATIC_CLIENT_ID, TEST_STATIC_CLIENT_SECRET))
        .type('form')
        .send({
          grant_type: 'authorization_code',
          code,
          redirect_uri: GOOGLE_CALLBACK,
          code_verifier: pkce.verifier,
        })
        .expect(200);

      expect(tokenRes.body.token_type).toBe('Bearer');
      expect(tokenRes.body.expires_in).toBe(86400);
      expect(typeof tokenRes.body.access_token).toBe('string');
      expect(typeof tokenRes.body.refresh_token).toBe('string');

      // Replaying the same authorization code must fail
      const replayRes = await request(ctx.gateway)
        .post('/oauth/token')
        .set('Authorization', basicAuthHeader(TEST_STATIC_CLIENT_ID, TEST_STATIC_CLIENT_SECRET))
        .type('form')
        .send({
          grant_type: 'authorization_code',
          code,
          redirect_uri: GOOGLE_CALLBACK,
          code_verifier: pkce.verifier,
        })
        .expect(400);
      expect(replayRes.body.error).toBe('invalid_grant');
    } finally {
      ctx.db.close();
    }
  });

  it('completes static client flow with body client_secret and rejects wrong secret', async () => {
    const ctx = createGatewayContext();
    try {
      const pkce = makePkcePair('static-body-flow-verifier-01234567890123456789');
      const code = await authorizeForCode(ctx.gateway, {
        clientId: TEST_STATIC_CLIENT_ID,
        redirectUri: GOOGLE_CALLBACK,
        codeChallenge: pkce.challenge,
      });

      await request(ctx.gateway)
        .post('/oauth/token')
        .type('form')
        .send({
          grant_type: 'authorization_code',
          client_id: TEST_STATIC_CLIENT_ID,
          client_secret: 'wrong-secret',
          code,
          redirect_uri: GOOGLE_CALLBACK,
          code_verifier: pkce.verifier,
        })
        .expect(401);

      const okRes = await request(ctx.gateway)
        .post('/oauth/token')
        .type('form')
        .send({
          grant_type: 'authorization_code',
          client_id: TEST_STATIC_CLIENT_ID,
          client_secret: TEST_STATIC_CLIENT_SECRET,
          code,
          redirect_uri: GOOGLE_CALLBACK,
          code_verifier: pkce.verifier,
        })
        .expect(200);

      expect(okRes.body.access_token).toBeTruthy();
      expect(okRes.body.refresh_token).toBeTruthy();
    } finally {
      ctx.db.close();
    }
  });

  it('completes DCR public client (auth_method: "none") and DCR confidential client flows', async () => {
    const ctx = createGatewayContext();
    try {
      // 1) DCR public client (none)
      const regPublic = await request(ctx.gateway)
        .post('/oauth/register')
        .send({
          client_name: 'Gemini App',
          redirect_uris: [GOOGLE_CALLBACK],
          token_endpoint_auth_method: 'none',
        })
        .expect(201);
      const pubId = regPublic.body.client_id as string;
      const pkce1 = makePkcePair('dcr-public-verifier-012345678901234567890123');
      const code1 = await authorizeForCode(ctx.gateway, {
        clientId: pubId,
        redirectUri: GOOGLE_CALLBACK,
        codeChallenge: pkce1.challenge,
      });

      const tok1 = await request(ctx.gateway)
        .post('/oauth/token')
        .type('form')
        .send({
          grant_type: 'authorization_code',
          client_id: pubId,
          code: code1,
          redirect_uri: GOOGLE_CALLBACK,
          code_verifier: pkce1.verifier,
        })
        .expect(200);
      expect(tok1.body.access_token).toBeTruthy();
      expect(tok1.body.refresh_token).toBeTruthy();

      // 2) DCR confidential client (client_secret_post)
      const regPost = await request(ctx.gateway)
        .post('/oauth/register')
        .send({
          client_name: 'DCR Secret Post',
          redirect_uris: [GOOGLE_CALLBACK],
          token_endpoint_auth_method: 'client_secret_post',
        })
        .expect(201);
      const postId = regPost.body.client_id as string;
      const postSecret = regPost.body.client_secret as string;
      const pkce2 = makePkcePair('dcr-secret-post-verifier-01234567890123456789');
      const code2 = await authorizeForCode(ctx.gateway, {
        clientId: postId,
        redirectUri: GOOGLE_CALLBACK,
        codeChallenge: pkce2.challenge,
      });

      const tok2 = await request(ctx.gateway)
        .post('/oauth/token')
        .type('form')
        .send({
          grant_type: 'authorization_code',
          client_id: postId,
          client_secret: postSecret,
          code: code2,
          redirect_uri: GOOGLE_CALLBACK,
          code_verifier: pkce2.verifier,
        })
        .expect(200);
      expect(tok2.body.access_token).toBeTruthy();
    } finally {
      ctx.db.close();
    }
  });

  it('rejects expired authorization codes', async () => {
    let nowMs = 1_700_000_000_000;
    const ctx = createGatewayContext({ now: () => nowMs });
    try {
      const pkce = makePkcePair('expiring-code-verifier-012345678901234567890');
      const code = await authorizeForCode(ctx.gateway, {
        clientId: TEST_STATIC_CLIENT_ID,
        redirectUri: GOOGLE_CALLBACK,
        codeChallenge: pkce.challenge,
      });

      // Advance clock beyond 5 minute auth code TTL
      nowMs += AUTH_CODE_TTL_MS + 1;

      const res = await request(ctx.gateway)
        .post('/oauth/token')
        .set('Authorization', basicAuthHeader(TEST_STATIC_CLIENT_ID, TEST_STATIC_CLIENT_SECRET))
        .type('form')
        .send({
          grant_type: 'authorization_code',
          code,
          redirect_uri: GOOGLE_CALLBACK,
          code_verifier: pkce.verifier,
        })
        .expect(400);
      expect(res.body.error).toBe('invalid_grant');
    } finally {
      ctx.db.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Persistent Non-Rotating Refresh Token & SQLite Reopen                      */
/* -------------------------------------------------------------------------- */

describe('Phase 1 — Persistent Non-Rotating Refresh Token & SQLite Persistence', () => {
  it('never rotates refresh_token, extends expiry by 90d, and survives store/DB re-instantiation', async () => {
    let nowMs = 1_700_000_000_000;
    const ctx = createGatewayContext({ now: () => nowMs });
    const env = ctx.env;
    const dbPath = ctx.dbPath;

    const reg = await request(ctx.gateway)
      .post('/oauth/register')
      .send({
        client_name: 'Persistent Gemini',
        redirect_uris: [GOOGLE_CALLBACK],
        token_endpoint_auth_method: 'none',
      })
      .expect(201);
    const clientId = reg.body.client_id as string;

    const pkce = makePkcePair('persistent-refresh-verifier-01234567890123456');
    const authRes = await request(ctx.gateway)
      .post('/oauth/authorize')
      .type('form')
      .send({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: GOOGLE_CALLBACK,
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
        password: TEST_MASTER_PASSWORD,
        decision: 'approve',
      })
      .expect(302);
    const code = new URL(authRes.headers.location as string).searchParams.get('code')!;

    const firstTokenRes = await request(ctx.gateway)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        redirect_uri: GOOGLE_CALLBACK,
        code_verifier: pkce.verifier,
      })
      .expect(200);

    const firstAccess = firstTokenRes.body.access_token as string;
    const originalRefresh = firstTokenRes.body.refresh_token as string;

    // Advance 10 days and refresh
    nowMs += 10 * 24 * 60 * 60 * 1000;

    const refreshedRes = await request(ctx.gateway)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: originalRefresh,
      })
      .expect(200);

    const secondAccess = refreshedRes.body.access_token as string;
    const returnedRefresh = refreshedRes.body.refresh_token as string;

    expect(returnedRefresh).toBe(originalRefresh);
    expect(secondAccess).not.toBe(firstAccess);

    // Cross-client refresh must be rejected
    await request(ctx.gateway)
      .post('/oauth/token')
      .set('Authorization', basicAuthHeader(TEST_STATIC_CLIENT_ID, TEST_STATIC_CLIENT_SECRET))
      .type('form')
      .send({
        grant_type: 'refresh_token',
        refresh_token: originalRefresh,
      })
      .expect(400);

    // Close original DB & reopen a brand new HubDatabase + OAuthStore on the same SQLite file
    ctx.db.close();

    const reopenedDb = new HubDatabase({ dbPath });
    try {
      const reopenedStore = new OAuthStore({ db: reopenedDb, env, now: () => nowMs });

      // Old access token was replaced; new access token is valid after restart
      expect(reopenedStore.verifyAccessToken(firstAccess)).toBeNull();
      const verified = reopenedStore.verifyAccessToken(secondAccess);
      expect(verified).not.toBeNull();
      expect(verified?.clientId).toBe(clientId);

      // Verify refresh_expires_at was extended to nowMs + 90 days
      const tokenRow = reopenedDb.get<OAuthTokenRow>(
        'SELECT * FROM oauth_tokens WHERE refresh_token = ?',
        [originalRefresh],
      );
      expect(tokenRow?.refresh_expires_at).toBe(nowMs + REFRESH_TOKEN_TTL_MS);

      // Refreshing again on the reopened store still returns the exact same refresh_token
      const thirdPair = reopenedStore.refreshAccessToken(originalRefresh, clientId);
      expect(thirdPair).not.toBeNull();
      expect(thirdPair?.refreshToken).toBe(originalRefresh);
      expect(thirdPair?.accessToken).not.toBe(secondAccess);
    } finally {
      reopenedDb.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Bearer Middleware, Expiry, Revocation & Dual-Port Isolation                */
/* -------------------------------------------------------------------------- */

describe('Phase 1 — requireBearerAuth, Revocation & Port Isolation', () => {
  it('enforces Bearer auth with WWW-Authenticate, handles expiry & revocation, and isolates admin', async () => {
    let nowMs = 1_700_000_000_000;
    const ctx = createGatewayContext({ now: () => nowMs });
    try {
      const protectedApp = express();
      protectedApp.use(
        createOAuthRouter({
          store: ctx.store,
          env: ctx.env,
          logger: silentLogger,
          now: () => nowMs,
        }),
      );
      protectedApp.get(
        '/protected-mcp',
        requireBearerAuth({ store: ctx.store, hubPublicUrl: ctx.env.hubPublicUrl }),
        (req, res) => {
          res.status(200).json({ ok: true, clientId: req.oauthAuth?.clientId });
        },
      );

      // Missing token -> 401 + WWW-Authenticate
      const noToken = await request(protectedApp).get('/protected-mcp').expect(401);
      expect(noToken.headers['www-authenticate']).toBe(
        'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"',
      );

      // Invalid token -> 401 + WWW-Authenticate
      const badToken = await request(protectedApp)
        .get('/protected-mcp')
        .set('Authorization', 'Bearer not-a-valid-token')
        .expect(401);
      expect(badToken.headers['www-authenticate']).toBe(
        'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"',
      );

      // Valid token -> 200
      const dcrClient = ctx.store.registerDynamicClient({
        clientName: 'Bearer Test',
        redirectUris: [GOOGLE_CALLBACK],
      });
      const pair = ctx.store.issueInitialTokens(dcrClient.clientId);

      const ok = await request(protectedApp)
        .get('/protected-mcp')
        .set('Authorization', `Bearer ${pair.accessToken}`)
        .expect(200);
      expect(ok.body).toEqual({ ok: true, clientId: dcrClient.clientId });

      // Access token expires after 24h
      nowMs += ACCESS_TOKEN_TTL_MS + 1;
      await request(protectedApp)
        .get('/protected-mcp')
        .set('Authorization', `Bearer ${pair.accessToken}`)
        .expect(401);

      // Refresh brings back a valid access token
      const refreshed = ctx.store.refreshAccessToken(pair.refreshToken, dcrClient.clientId);
      expect(refreshed).not.toBeNull();
      await request(protectedApp)
        .get('/protected-mcp')
        .set('Authorization', `Bearer ${refreshed!.accessToken}`)
        .expect(200);

      // Emergency revokeAllTokens invalidates tokens & optionally removes DCR clients
      const rev = ctx.store.revokeAllTokens(true);
      expect(rev.revokedTokens).toBeGreaterThanOrEqual(1);
      expect(rev.deletedDcrClients).toBe(1);
      await request(protectedApp)
        .get('/protected-mcp')
        .set('Authorization', `Bearer ${refreshed!.accessToken}`)
        .expect(401);
      expect(ctx.store.findClient(dcrClient.clientId)).toBeNull();
      // Static client remains available
      expect(ctx.store.findClient(TEST_STATIC_CLIENT_ID)).not.toBeNull();

      // Dual-port isolation: Admin must NOT serve OAuth routes, Gateway must NOT serve /api/admin/*
      await request(ctx.admin).get('/.well-known/oauth-authorization-server').expect(404);
      await request(ctx.admin).post('/oauth/register').send({ redirect_uris: [GOOGLE_CALLBACK] }).expect(404);
      await request(ctx.gateway).get('/api/admin/overview').expect(404);
    } finally {
      ctx.db.close();
    }
  });
});
