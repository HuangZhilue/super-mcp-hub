import crypto from 'node:crypto';
import type {
  HubDatabase,
  OAuthAuthCodeRow,
  OAuthClientRow,
  OAuthTokenRow,
} from '../../core/db.js';
import type { HubEnv } from '../../core/env.js';

/* -------------------------------------------------------------------------- */
/* Constants & Types                                                          */
/* -------------------------------------------------------------------------- */

export const MAX_DCR_CLIENTS = 50;
export const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
export const ACCESS_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
export const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const DEFAULT_SCOPE = 'mcp:tools';

export type TokenEndpointAuthMethod = 'none' | 'client_secret_post' | 'client_secret_basic';

export interface OAuthStoreOptions {
  db: HubDatabase;
  env?: Pick<HubEnv, 'oauthClientId' | 'oauthClientSecret'>;
  now?: () => number;
}

export interface OAuthClient {
  clientId: string;
  clientSecret: string | null;
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  tokenEndpointAuthMethod: TokenEndpointAuthMethod;
  source: 'static' | 'dcr';
  metadata: Record<string, unknown>;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface RegisterDynamicClientInput {
  clientName?: string;
  redirectUris: string[];
  tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
  grantTypes?: string[];
  metadata?: Record<string, unknown>;
}

export interface SaveAuthCodeInput {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod?: 'S256';
  scope?: string;
  profile?: string | null;
  resource?: string | null;
}

export interface AuthCodeRecord {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  profile: string | null;
  resource: string | null;
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  scope: string;
  clientId: string;
  profile: string | null;
  accessExpiresAt: number;
  refreshExpiresAt: number;
}

export interface VerifiedToken {
  accessToken: string;
  clientId: string;
  scope: string;
  profile: string | null;
  accessExpiresAt: number;
  refreshExpiresAt: number;
}

export interface RevokeResult {
  revokedTokens: number;
  deletedAuthCodes: number;
  deletedDcrClients: number;
}

/* -------------------------------------------------------------------------- */
/* Crypto Helpers                                                             */
/* -------------------------------------------------------------------------- */

const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;

/**
 * Constant-time UTF-8 string comparison. Pads the shorter buffer during
 * length-mismatched comparisons so `timingSafeEqual` never throws and no byte
 * content leaks through early return.
 */
export function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies an RFC 7636 PKCE `S256` code_verifier against the stored
 * `code_challenge` (`BASE64URL-ENCODE(SHA256(ASCII(code_verifier)))`).
 */
export function verifyPkceS256(codeVerifier: string, codeChallenge: string): boolean {
  if (!PKCE_VERIFIER_PATTERN.test(codeVerifier)) {
    return false;
  }
  const digest = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  return timingSafeStringEqual(digest, codeChallenge);
}

/* -------------------------------------------------------------------------- */
/* Row Parsers                                                                */
/* -------------------------------------------------------------------------- */

function parseJsonStringArray(raw: string, fallback: string[]): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
      return parsed;
    }
  } catch {
    /* ignore malformed JSON and fall back */
  }
  return fallback;
}

function parseJsonRecord(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* ignore malformed JSON */
  }
  return {};
}

function normalizeAuthMethod(value: string): TokenEndpointAuthMethod {
  if (value === 'client_secret_post' || value === 'client_secret_basic' || value === 'none') {
    return value;
  }
  return 'none';
}

function rowToClient(row: OAuthClientRow): OAuthClient {
  return {
    clientId: row.client_id,
    clientSecret: row.client_secret,
    clientName: row.client_name,
    redirectUris: parseJsonStringArray(row.redirect_uris, []),
    grantTypes: parseJsonStringArray(row.grant_types, ['authorization_code', 'refresh_token']),
    tokenEndpointAuthMethod: normalizeAuthMethod(row.token_endpoint_auth_method),
    source: row.source,
    metadata: parseJsonRecord(row.metadata),
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

function rowToAuthCode(row: OAuthAuthCodeRow): AuthCodeRecord {
  return {
    code: row.code,
    clientId: row.client_id,
    redirectUri: row.redirect_uri,
    codeChallenge: row.code_challenge,
    codeChallengeMethod: row.code_challenge_method,
    scope: row.scope,
    profile: row.profile,
    resource: row.resource,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
  };
}

/* -------------------------------------------------------------------------- */
/* Store                                                                      */
/* -------------------------------------------------------------------------- */

export class OAuthStore {
  private readonly db: HubDatabase;
  private readonly env: Pick<HubEnv, 'oauthClientId' | 'oauthClientSecret'>;
  private readonly now: () => number;

  constructor(options: OAuthStoreOptions) {
    this.db = options.db;
    this.env = options.env ?? {};
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Registers an RFC 7591 dynamic client in SQLite (`dcr_*`), enforcing the
   * 50-client cap by evicting the least-recently-used DCR clients (and revoking
   * any active tokens belonging to evicted clients).
   */
  registerDynamicClient(input: RegisterDynamicClientInput): OAuthClient {
    const now = this.now();
    const clientId = `dcr_${crypto.randomBytes(18).toString('base64url')}`;
    const authMethod: TokenEndpointAuthMethod = input.tokenEndpointAuthMethod ?? 'none';
    const clientSecret = authMethod !== 'none' ? crypto.randomBytes(32).toString('base64url') : null;
    const clientName = input.clientName ?? '';
    const redirectUris = [...input.redirectUris];
    const grantTypes = input.grantTypes?.length
      ? [...input.grantTypes]
      : ['authorization_code', 'refresh_token'];
    const metadata = input.metadata ? { ...input.metadata } : {};

    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO oauth_clients (
          client_id,
          client_secret,
          client_name,
          redirect_uris,
          grant_types,
          token_endpoint_auth_method,
          source,
          metadata,
          created_at,
          last_used_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'dcr', ?, ?, NULL)`,
        [
          clientId,
          clientSecret,
          clientName,
          JSON.stringify(redirectUris),
          JSON.stringify(grantTypes),
          authMethod,
          JSON.stringify(metadata),
          now,
        ],
      );

      const countRow = this.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM oauth_clients WHERE source = 'dcr'",
      );
      const total = Number(countRow?.n ?? 0);
      if (total > MAX_DCR_CLIENTS) {
        const overflow = total - MAX_DCR_CLIENTS;
        const staleRows = this.db.all<{ client_id: string }>(
          `SELECT client_id
           FROM oauth_clients
           WHERE source = 'dcr'
           ORDER BY COALESCE(last_used_at, created_at) ASC, created_at ASC, rowid ASC
           LIMIT ?`,
          [overflow],
        );

        for (const stale of staleRows) {
          this.db.run('DELETE FROM oauth_clients WHERE client_id = ?', [stale.client_id]);
          this.db.run(
            'UPDATE oauth_tokens SET revoked_at = ?, updated_at = ? WHERE client_id = ? AND revoked_at IS NULL',
            [now, now, stale.client_id],
          );
          this.db.run('DELETE FROM oauth_auth_codes WHERE client_id = ?', [stale.client_id]);
        }
      }
    });

    return {
      clientId,
      clientSecret,
      clientName,
      redirectUris,
      grantTypes,
      tokenEndpointAuthMethod: authMethod,
      source: 'dcr',
      metadata,
      createdAt: now,
      lastUsedAt: null,
    };
  }

  /**
   * Resolves a client by ID: checks the `.env` pre-registered static client
   * first, then queries `oauth_clients` in SQLite.
   */
  findClient(clientId: string): OAuthClient | null {
    if (
      this.env.oauthClientId !== undefined &&
      this.env.oauthClientSecret !== undefined &&
      clientId === this.env.oauthClientId
    ) {
      return {
        clientId: this.env.oauthClientId,
        clientSecret: this.env.oauthClientSecret,
        clientName: 'Pre-registered Static Client',
        redirectUris: [],
        grantTypes: ['authorization_code', 'refresh_token'],
        tokenEndpointAuthMethod: 'client_secret_basic',
        source: 'static',
        metadata: {},
        createdAt: 0,
        lastUsedAt: null,
      };
    }

    const row = this.db.get<OAuthClientRow>(
      'SELECT * FROM oauth_clients WHERE client_id = ?',
      [clientId],
    );
    return row ? rowToClient(row) : null;
  }

  /** Updates `last_used_at` for DCR clients so active clients stay out of LRU eviction. */
  touchClient(clientId: string): void {
    const now = this.now();
    this.db.run(
      "UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ? AND source = 'dcr'",
      [now, clientId],
    );
  }

  /** Lists all stored DCR clients (most recently created first). */
  listDcrClients(): OAuthClient[] {
    const rows = this.db.all<OAuthClientRow>(
      "SELECT * FROM oauth_clients WHERE source = 'dcr' ORDER BY created_at DESC",
    );
    return rows.map(rowToClient);
  }

  /** Persists a single-use authorization code valid for 5 minutes. */
  saveAuthCode(input: SaveAuthCodeInput): AuthCodeRecord {
    const now = this.now();
    const code = crypto.randomBytes(32).toString('base64url');
    const expiresAt = now + AUTH_CODE_TTL_MS;
    const method = input.codeChallengeMethod ?? 'S256';
    const scope = input.scope && input.scope.trim() !== '' ? input.scope : DEFAULT_SCOPE;
    const profile = input.profile ?? null;
    const resource = input.resource ?? null;

    this.db.transaction(() => {
      this.db.run('DELETE FROM oauth_auth_codes WHERE expires_at <= ?', [now]);
      this.db.run(
        `INSERT INTO oauth_auth_codes (
          code,
          client_id,
          redirect_uri,
          code_challenge,
          code_challenge_method,
          scope,
          profile,
          resource,
          created_at,
          expires_at,
          used_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        [
          code,
          input.clientId,
          input.redirectUri,
          input.codeChallenge,
          method,
          scope,
          profile,
          resource,
          now,
          expiresAt,
        ],
      );
    });

    return {
      code,
      clientId: input.clientId,
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      codeChallengeMethod: method,
      scope,
      profile,
      resource,
      createdAt: now,
      expiresAt,
      usedAt: null,
    };
  }

  /**
   * Atomically consumes a single-use authorization code. Returns `null` if the
   * code is unknown, already consumed, or expired.
   */
  consumeAuthCode(code: string): AuthCodeRecord | null {
    const now = this.now();
    return this.db.transaction(() => {
      const row = this.db.get<OAuthAuthCodeRow>(
        'SELECT * FROM oauth_auth_codes WHERE code = ?',
        [code],
      );
      if (!row) return null;
      if (row.used_at !== null) return null;
      if (row.expires_at <= now) return null;

      const updated = this.db.run(
        'UPDATE oauth_auth_codes SET used_at = ? WHERE code = ? AND used_at IS NULL',
        [now, code],
      );
      if (updated !== 1) return null;

      return {
        ...rowToAuthCode(row),
        usedAt: now,
      };
    });
  }

  /** Issues a 24h access_token and 90d refresh_token stored in `oauth_tokens`. */
  issueInitialTokens(
    clientId: string,
    options: { scope?: string; profile?: string | null } = {},
  ): TokenPair {
    const now = this.now();
    const accessToken = `smh_at_${crypto.randomBytes(32).toString('base64url')}`;
    const refreshToken = `smh_rt_${crypto.randomBytes(32).toString('base64url')}`;
    const scope = options.scope && options.scope.trim() !== '' ? options.scope : DEFAULT_SCOPE;
    const profile = options.profile ?? null;
    const accessExpiresAt = now + ACCESS_TOKEN_TTL_MS;
    const refreshExpiresAt = now + REFRESH_TOKEN_TTL_MS;

    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO oauth_tokens (
          access_token,
          refresh_token,
          client_id,
          scope,
          profile,
          access_expires_at,
          refresh_expires_at,
          revoked_at,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        [
          accessToken,
          refreshToken,
          clientId,
          scope,
          profile,
          accessExpiresAt,
          refreshExpiresAt,
          now,
          now,
        ],
      );
      this.touchClient(clientId);
    });

    return {
      accessToken,
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      scope,
      clientId,
      profile,
      accessExpiresAt,
      refreshExpiresAt,
    };
  }

  /**
   * Refreshes an access token for `clientId` WITHOUT rotating `refresh_token`
   * (Google Persistent Linking requirement). Extends `refresh_expires_at` by 90d
   * and returns the exact same `refresh_token`.
   */
  refreshAccessToken(refreshToken: string, clientId: string): TokenPair | null {
    const now = this.now();
    return this.db.transaction(() => {
      const row = this.db.get<OAuthTokenRow>(
        'SELECT * FROM oauth_tokens WHERE refresh_token = ?',
        [refreshToken],
      );
      if (!row) return null;
      if (row.revoked_at !== null) return null;
      if (row.refresh_expires_at <= now) return null;
      if (row.client_id !== clientId) return null;

      const nextAccessToken = `smh_at_${crypto.randomBytes(32).toString('base64url')}`;
      const nextAccessExpiresAt = now + ACCESS_TOKEN_TTL_MS;
      const nextRefreshExpiresAt = now + REFRESH_TOKEN_TTL_MS;

      const changed = this.db.run(
        `UPDATE oauth_tokens
         SET access_token = ?,
             access_expires_at = ?,
             refresh_expires_at = ?,
             updated_at = ?
         WHERE refresh_token = ? AND revoked_at IS NULL`,
        [nextAccessToken, nextAccessExpiresAt, nextRefreshExpiresAt, now, row.refresh_token],
      );
      if (changed !== 1) return null;

      this.touchClient(clientId);

      return {
        accessToken: nextAccessToken,
        refreshToken: row.refresh_token,
        tokenType: 'Bearer',
        expiresIn: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
        scope: row.scope,
        clientId: row.client_id,
        profile: row.profile,
        accessExpiresAt: nextAccessExpiresAt,
        refreshExpiresAt: nextRefreshExpiresAt,
      };
    });
  }

  /** Validates an active bearer access token. */
  verifyAccessToken(token: string): VerifiedToken | null {
    if (!token) return null;
    const now = this.now();
    const row = this.db.get<OAuthTokenRow>(
      'SELECT * FROM oauth_tokens WHERE access_token = ?',
      [token],
    );
    if (!row) return null;
    if (row.revoked_at !== null) return null;
    if (row.access_expires_at <= now) return null;
    if (row.refresh_expires_at <= now) return null;

    return {
      accessToken: row.access_token,
      clientId: row.client_id,
      scope: row.scope,
      profile: row.profile,
      accessExpiresAt: row.access_expires_at,
      refreshExpiresAt: row.refresh_expires_at,
    };
  }

  /**
   * Emergency revocation: marks all active tokens revoked, wipes pending auth
   * codes, and optionally removes all dynamically registered clients.
   */
  revokeAllTokens(clearDcrClients = false): RevokeResult {
    const now = this.now();
    return this.db.transaction(() => {
      const revokedTokens = this.db.run(
        'UPDATE oauth_tokens SET revoked_at = ?, updated_at = ? WHERE revoked_at IS NULL',
        [now, now],
      );
      const deletedAuthCodes = this.db.run('DELETE FROM oauth_auth_codes');
      const deletedDcrClients = clearDcrClients
        ? this.db.run("DELETE FROM oauth_clients WHERE source = 'dcr'")
        : 0;

      return {
        revokedTokens,
        deletedAuthCodes,
        deletedDcrClients,
      };
    });
  }
}
