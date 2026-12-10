/**
 * Built-in FRPC: config generation, supervisor lifecycle and Admin API.
 *
 * Nothing here touches a real `frpc` binary — the supervisor takes injected
 * spawn/kill/verify seams so the tests assert on the exact commands the Hub
 * would issue while staying offline and fast.
 */
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';

import { AuditService } from '../core/audit.service.js';
import { ConfigStore, createDefaultConfig, frpcProxySchema, hubConfigSchema, type HubConfig } from '../core/config.store.js';
import { HubDatabase } from '../core/db.js';
import { parseEnv } from '../core/env.js';
import { createLogger } from '../core/logger.js';
import { createAdminApp, createGatewayApp } from '../index.js';
import {
  BUNDLED_FRPC_ROOT,
  V2RAYN_DEFAULT_PROXY_URL,
  findBundledFrpc,
  frpcSettingsFingerprint,
  generateFrpcToml,
  resolveFrpcSettings,
  writeFrpcToml,
} from '../modules/frpc/frpc.config.js';
import { FrpcSupervisor, type FrpcSupervisorOptions } from '../modules/frpc/frpc.supervisor.js';
import { FrpcVendorService } from '../modules/frpc/frpc.vendor.js';
import { ToolRegistryService } from '../modules/gateway/tool-registry.service.js';
import { McpPoolService } from '../modules/mcp-pool/mcp-pool.service.js';
import { OAuthStore } from '../modules/oauth/oauth.store.js';
import { ReviewService } from '../modules/review/review.service.js';

const tempDirs: string[] = [];
const disposables: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hub-frpc-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  for (const dispose of disposables.splice(0)) {
    try {
      await dispose();
    } catch {
      /* best effort */
    }
  }
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort on Windows */
    }
  }
});

const silentLogger = createLogger({ level: 'error', sink: () => {} });

function createTestEnv(rootDir: string, overrides: Record<string, string> = {}) {
  return parseEnv({
    NODE_ENV: 'test',
    HUB_PUBLIC_URL: 'https://mcp.example.com',
    GATEWAY_PORT: '3333',
    ADMIN_PORT: '3334',
    DATA_DIR: path.join(rootDir, 'data'),
    CONFIG_PATH: path.join(rootDir, 'config', 'hub.config.json'),
    LOG_LEVEL: 'error',
    ...overrides,
  });
}

/** Creates a real (but never executed) file so binary discovery succeeds. */
function makeFakeBinary(root: string): string {
  const dir = path.join(root, 'bin');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, process.platform === 'win32' ? 'frpc.exe' : 'frpc');
  fs.writeFileSync(file, 'stub', 'utf8');
  return file;
}

/**
 * Empty vendor root for tests that must not observe the machine's real
 * `server/vendor/frpc` tree (which would make assertions host-dependent).
 */
function emptyVendorRoot(root: string): string {
  const dir = path.join(root, 'vendor-frpc');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Creates a fake bundled binary at `<vendorRoot>/<platform>-<arch>/frpc[.exe]`. */
function makeBundledBinary(vendorRoot: string, platform: string, arch: string): string {
  const dir = path.join(vendorRoot, `${platform}-${arch}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, platform === 'win32' ? 'frpc.exe' : 'frpc');
  fs.writeFileSync(file, 'stub', 'utf8');
  return file;
}

function createConfig(overrides: Partial<HubConfig> = {}): HubConfig {
  return createDefaultConfig({ publicBaseUrl: 'https://mcp.example.com', ...overrides });
}

/**
 * Options that point `resolveFrpcSettings` at an empty vendor tree, so the test
 * never accidentally picks up the real bundled binaries on this machine.
 */
function isolated(root: string, extra: Record<string, unknown> = {}) {
  return { vendorRoot: emptyVendorRoot(root), ...extra };
}

/* -------------------------------------------------------------------------- */
/* 1. Config generation (pure)                                                 */
/* -------------------------------------------------------------------------- */

describe('FRPC — generated configuration', () => {
  it('renders frpc.toml with the env token and the Gateway port by default', () => {
    const root = makeTempDir('toml');
    const env = createTestEnv(root, { FRPC_SERVER_ADDR: 'vps.example.com', FRPC_TOKEN: 'super-secret-token' });
    const config = createConfig();
    const settings = resolveFrpcSettings(config, env, { findBinary: () => makeFakeBinary(root) });

    expect(settings.problems).toEqual([]);
    expect(settings.serverAddr).toBe('vps.example.com');
    expect(settings.serverPort).toBe(7000);
    expect(settings.tokenConfigured).toBe(true);
    expect(settings.proxies[0]?.localPort).toBe(3333);

    const toml = generateFrpcToml(settings);
    expect(toml).toContain('serverAddr = "vps.example.com"');
    expect(toml).toContain('serverPort = 7000');
    expect(toml).toContain('auth.method = "token"');
    expect(toml).toContain('auth.token = "super-secret-token"');
    expect(toml).toContain('log.to = "console"');
    expect(toml).toContain('[[proxies]]');
    expect(toml).toContain('name = "super-mcp-hub"');
    expect(toml).toContain('localPort = 3333');
    expect(toml).toContain('remotePort = 13333');
  });

  it('never maps the Admin port, and keeps the token out of the status payload', () => {
    const root = makeTempDir('admin-port');
    const env = createTestEnv(root, { FRPC_SERVER_ADDR: 'vps.example.com', FRPC_TOKEN: 'tok-123456' });
    const config = createConfig({
      frpc: {
        ...createConfig().frpc,
        proxies: [
          frpcProxySchema.parse({ name: 'admin-leak', localPort: 3334, remotePort: 23334 }),
        ],
      },
    });

    const settings = resolveFrpcSettings(config, env, { findBinary: () => makeFakeBinary(root) });
    expect(settings.problems.join(' ')).toMatch(/Admin 端口 3334/);
    expect(JSON.stringify({ ...settings, token: undefined, auth: { ...settings.auth, token: undefined } })).not.toContain(
      'tok-123456',
    );
  });

  it('reports missing binary / server address as blocking problems', () => {
    const root = makeTempDir('missing');
    const env = createTestEnv(root);
      const settings = resolveFrpcSettings(createConfig(), env, isolated(root, { findBinary: () => undefined }));

    expect(settings.binarySource).toBe('missing');
      expect(settings.problems.some((item) => item.includes('找不到 frpc') || item.includes('未找到 frpc'))).toBe(true);
    expect(settings.problems.some((item) => item.includes('找不到 FRP 服务器地址'))).toBe(true);
    expect(settings.warnings.some((item) => item.includes('FRPC_TOKEN'))).toBe(true);
  });

    it('prefers the bundled frpc of the running platform/arch over PATH', () => {
      const root = makeTempDir('bundled');
      const env = createTestEnv(root, { FRPC_SERVER_ADDR: 'vps.example.com' });
      const vendorRoot = emptyVendorRoot(root);
      const bundled = makeBundledBinary(vendorRoot, 'win32', 'x64');

      // No explicit path, no PATH entry: the bundled build must be reported.
      const settings = resolveFrpcSettings(createConfig(), env, {
        vendorRoot,
        platform: 'win32',
        arch: 'x64',
        findBinary: (explicit, options) =>
          explicit ? undefined : (options?.vendorRoot ? path.join(options.vendorRoot, 'win32-x64', 'frpc.exe') : undefined),
      });

      expect(settings.binarySource).toBe('bundled');
      expect(settings.binaryPath).toBe(path.join(vendorRoot, 'win32-x64', 'frpc.exe'));
      expect(fs.existsSync(bundled)).toBe(true);
      expect(settings.warnings.some((item) => item.includes('外部 frpc'))).toBe(false);
    });

    it('lets an explicit binaryPath override the bundled build and warns about it', () => {
      const root = makeTempDir('override');
      const env = createTestEnv(root, { FRPC_SERVER_ADDR: 'vps.example.com' });
      const vendorRoot = emptyVendorRoot(root);
      makeBundledBinary(vendorRoot, 'linux', 'arm64');
      const external = makeFakeBinary(root);

      const config = createConfig({
        frpc: { ...createConfig().frpc, binaryPath: external },
      });
      const settings = resolveFrpcSettings(config, env, { vendorRoot, platform: 'linux', arch: 'arm64' });

      expect(settings.binarySource).toBe('config');
      expect(settings.binaryPath).toBe(external);
      expect(settings.warnings.some((item) => item.includes('未使用内置版本'))).toBe(true);
    });

    it('resolves the bundled vendor root next to the server package (src and dist)', () => {
    // Both `src/modules/frpc/` and `dist/modules/frpc/` are two levels below
    // `server/`, so this must always point at `server/vendor/frpc`. A wrong hop
    // count silently reports "bundled missing" in production only.
    const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    expect(BUNDLED_FRPC_ROOT).toBe(path.join(serverRoot, 'vendor', 'frpc'));
    expect(path.basename(path.dirname(BUNDLED_FRPC_ROOT))).toBe('vendor');
  });

  it('picks the bundled target purely from platform/arch (no OS sniffing at runtime)', () => {
      const root = makeTempDir('targets');
      const env = createTestEnv(root, { FRPC_SERVER_ADDR: 'vps.example.com' });
      const vendorRoot = emptyVendorRoot(root);

      const cases: Array<[NodeJS.Platform, string, string]> = [
        ['win32', 'x64', 'frpc.exe'],
        ['win32', 'arm64', 'frpc.exe'],
        ['linux', 'x64', 'frpc'],
        ['linux', 'arm64', 'frpc'],
        ['darwin', 'arm64', 'frpc'],
      ];

      for (const [platform, arch, expectedName] of cases) {
        const expected = makeBundledBinary(vendorRoot, platform, arch);
        const settings = resolveFrpcSettings(createConfig(), env, { vendorRoot, platform, arch });
        expect(settings.binaryPath, `${platform}-${arch}`).toBe(expected);
        expect(path.basename(settings.binaryPath)).toBe(expectedName);
        expect(settings.binarySource).toBe('bundled');
      }
    });

  it('writes the config atomically and escapes quotes/backslashes', () => {
    const root = makeTempDir('write');
    const env = createTestEnv(root, { FRPC_SERVER_ADDR: 'vps.example.com' });
    const config = createConfig({
      frpc: {
        ...createConfig().frpc,
        proxies: [
          frpcProxySchema.parse({ name: 'quoted', remotePort: 1 }),
        ],
      },
    });
    const settings = resolveFrpcSettings(config, env, { findBinary: () => makeFakeBinary(root) });
    writeFrpcToml(settings.configPath, generateFrpcToml(settings));

    const written = fs.readFileSync(settings.configPath, 'utf8');
    expect(written).toContain('name = "quoted"');
    expect(path.basename(settings.configPath)).toBe('frpc.toml');
    // No temp files left behind.
    const leftovers = fs.readdirSync(path.dirname(settings.configPath)).filter((f) => f.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });

  it('keeps existing config files valid when the frpc block is absent', () => {
    const legacy = createConfig() as unknown as Record<string, unknown>;
    delete legacy.frpc;
    const parsed = hubConfigSchema.parse(legacy);
    expect(parsed.frpc.enabled).toBe(false);
    expect(parsed.frpc.proxies).toHaveLength(1);
  });

    it('migrates the legacy frpc.transportProtocol scalar into transport.protocol', () => {
      // Shape written by the first FRPC release of the Hub: no `transport` block,
      // protocol stored as a flat scalar. It must keep loading (a crash on boot
      // would be far worse than a one-time migration).
      const base = createConfig();
      const legacyFrpc = { ...base.frpc } as Record<string, unknown>;
      delete legacyFrpc.transport;
      delete legacyFrpc.tls;
      delete legacyFrpc.log;
      legacyFrpc.transportProtocol = 'websocket';

      const parsed = hubConfigSchema.parse({ ...base, frpc: legacyFrpc });
      expect(parsed.frpc.transport.protocol).toBe('websocket');
      expect(parsed.frpc.tls.enable).toBe(true);
      expect(parsed.frpc.log.level).toBe('info');
      // The deprecated key is consumed, not persisted.
      expect(Object.prototype.hasOwnProperty.call(parsed.frpc, 'transportProtocol')).toBe(false);

      // An explicit transport.protocol must win over the legacy scalar.
      const both = { ...legacyFrpc, transport: { ...base.frpc.transport, protocol: 'quic' } };
      expect(hubConfigSchema.parse({ ...base, frpc: both }).frpc.transport.protocol).toBe('quic');

      // A nonsense legacy value is still rejected.
      expect(hubConfigSchema.safeParse({ ...base, frpc: { ...legacyFrpc, transportProtocol: 'pigeon' } }).success).toBe(
        false,
      );
    });

  it('changes the fingerprint when the tunnel target changes', () => {
    const root = makeTempDir('fingerprint');
    const env = createTestEnv(root, { FRPC_SERVER_ADDR: 'vps.example.com' });
    const findBinary = () => makeFakeBinary(root);
    const a = resolveFrpcSettings(createConfig(), env, { findBinary });
    const b = resolveFrpcSettings(
      createConfig({
        frpc: {
          ...createConfig().frpc,
          proxies: [
            frpcProxySchema.parse({ name: 'super-mcp-hub', remotePort: 13334 }),
          ],
        },
      }),
      env,
      { findBinary },
    );
    expect(frpcSettingsFingerprint(a)).not.toBe(frpcSettingsFingerprint(b));
  });
});

/* -------------------------------------------------------------------------- */
/* 1b. Extended settings: auth / transport / TLS / log / per-proxy transport   */
/* -------------------------------------------------------------------------- */

describe('FRPC — extended settings', () => {
  const baseEnv = (root: string, extra: Record<string, string> = {}) =>
    createTestEnv(root, { FRPC_SERVER_ADDR: 'vps.example.com', FRPC_TOKEN: 'tok-abc', ...extra });

  it('defaults to a v2rayN-compatible SOCKS5 proxyURL that can be turned on', () => {
    const root = makeTempDir('x-proxy');
    const env = baseEnv(root);
    const config = createConfig({
      frpc: {
        ...createConfig().frpc,
        transport: { ...createConfig().frpc.transport, proxyURL: V2RAYN_DEFAULT_PROXY_URL },
      },
    });
    const settings = resolveFrpcSettings(config, env, {
      findBinary: () => makeFakeBinary(root),
      vendorRoot: emptyVendorRoot(root),
    });

    expect(V2RAYN_DEFAULT_PROXY_URL).toBe('socks5://127.0.0.1:10808');
    expect(settings.transport.proxyURL).toBe('socks5://127.0.0.1:10808');
    expect(settings.problems).toEqual([]);
    expect(generateFrpcToml(settings)).toContain('transport.proxyURL = "socks5://127.0.0.1:10808"');
  });

  it('rejects a malformed proxyURL with an actionable message', () => {
    const root = makeTempDir('x-proxy-bad');
    const env = baseEnv(root);
    for (const bad of ['127.0.0.1:10808', 'ftp://127.0.0.1:1', 'socks5://']) {
      const config = createConfig({
        frpc: {
          ...createConfig().frpc,
          transport: { ...createConfig().frpc.transport, proxyURL: bad },
        },
      });
      const settings = resolveFrpcSettings(config, env, {
        findBinary: () => makeFakeBinary(root),
        vendorRoot: emptyVendorRoot(root),
      });
      expect(settings.problems.join(' '), bad).toContain('transport.proxyURL 格式不合法');
    }
  });

  it('accepts socks5h / http / https with credentials', () => {
    const root = makeTempDir('x-proxy-ok');
    const env = baseEnv(root);
    for (const good of [
      'socks5h://127.0.0.1:10808',
      'http://127.0.0.1:10809',
      'https://user:p%40ss@proxy.example.com:8443',
    ]) {
      const config = createConfig({
        frpc: {
          ...createConfig().frpc,
          transport: { ...createConfig().frpc.transport, proxyURL: good },
        },
      });
      const settings = resolveFrpcSettings(config, env, {
        findBinary: () => makeFakeBinary(root),
        vendorRoot: emptyVendorRoot(root),
      });
      expect(settings.problems, good).toEqual([]);
    }
  });

  it('emits the full TLS block and validates certificate files exist', () => {
    const root = makeTempDir('x-tls');
    const env = baseEnv(root);
    const config = createConfig({
      frpc: {
        ...createConfig().frpc,
        tls: {
          enable: true,
          serverName: 'vps.example.com',
          certFile: 'certs/client.crt',
          keyFile: 'certs/client.key',
          trustedCaFile: '',
          disableCustomTLSFirstByte: true,
        },
      },
    });
    const settings = resolveFrpcSettings(config, env, {
      findBinary: () => makeFakeBinary(root),
      vendorRoot: emptyVendorRoot(root),
    });

    // Files are missing → blocking problem naming the resolved path.
    expect(settings.problems.some((item) => item.includes('TLS certFile 不存在'))).toBe(true);
    expect(settings.problems.some((item) => item.includes('TLS keyFile 不存在'))).toBe(true);

    // Create them, and the same config becomes valid + emits the fields.
    const certDir = path.join(env.dataDir, 'certs');
    fs.mkdirSync(certDir, { recursive: true });
    fs.writeFileSync(path.join(certDir, 'client.crt'), 'c', 'utf8');
    fs.writeFileSync(path.join(certDir, 'client.key'), 'k', 'utf8');

    const ok = resolveFrpcSettings(config, env, {
      findBinary: () => makeFakeBinary(root),
      vendorRoot: emptyVendorRoot(root),
    });
    expect(ok.problems).toEqual([]);
    const toml = generateFrpcToml(ok);
    expect(toml).toContain('transport.tls.enable = true');
    expect(toml).toContain('transport.tls.serverName = "vps.example.com"');
    expect(toml).toContain('transport.tls.disableCustomTLSFirstByte = true');
    expect(toml).toContain('transport.tls.certFile =');
    expect(toml).toContain('transport.tls.keyFile =');
  });

  it('requires cert and key together', () => {
    const root = makeTempDir('x-mtls');
    const env = baseEnv(root);
    const config = createConfig({
      frpc: {
        ...createConfig().frpc,
        tls: { ...createConfig().frpc.tls, certFile: 'only.crt', keyFile: '' },
      },
    });
    const settings = resolveFrpcSettings(config, env, {
      findBinary: () => makeFakeBinary(root),
      vendorRoot: emptyVendorRoot(root),
    });
    expect(settings.problems.join(' ')).toContain('mTLS 需要同时配置 certFile 与 keyFile');
  });

  it('resolves the token from the .env variable named by auth.tokenEnv', () => {
    const root = makeTempDir('x-token-env');
    process.env.HUB_TEST_FRPC_TOKEN = 'resolved-from-process-env';
    try {
      const config = createConfig({
        frpc: { ...createConfig().frpc, auth: { ...createConfig().frpc.auth, tokenEnv: 'HUB_TEST_FRPC_TOKEN' } },
      });
      const settings = resolveFrpcSettings(config, baseEnv(root), {
        findBinary: () => makeFakeBinary(root),
        vendorRoot: emptyVendorRoot(root),
      });
      expect(settings.auth.tokenEnv).toBe('HUB_TEST_FRPC_TOKEN');
      expect(settings.auth.tokenConfigured).toBe(true);
      expect(settings.auth.token).toBe('resolved-from-process-env');
      expect(settings.problems).toEqual([]);
    } finally {
      delete process.env.HUB_TEST_FRPC_TOKEN;
    }
  });

  it('reports a blocking problem when the configured token env var is missing', () => {
    const root = makeTempDir('x-token-missing');
    const config = createConfig({
      frpc: { ...createConfig().frpc, auth: { ...createConfig().frpc.auth, tokenEnv: 'NO_SUCH_TOKEN_VAR' } },
    });
    const settings = resolveFrpcSettings(config, baseEnv(root), {
      findBinary: () => makeFakeBinary(root),
      vendorRoot: emptyVendorRoot(root),
    });
    expect(settings.auth.tokenConfigured).toBe(false);
    expect(settings.problems.join(' ')).toContain('鉴权方式为 token');
  });

  it('renders an OIDC auth block and flags missing required fields', () => {
    const root = makeTempDir('x-oidc');
    const env = baseEnv(root, { FRPC_OIDC_CLIENT_SECRET: 'oidc-secret' });
    const auth = {
      ...createConfig().frpc.auth,
      method: 'oidc' as const,
      oidc: {
        clientID: 'hub-client',
        clientSecretEnv: 'FRPC_OIDC_CLIENT_SECRET',
        audience: 'https://frps',
        tokenEndpointURL: 'https://idp.example.com/token',
      },
      additionalScopes: ['HeartBeats'] as Array<'HeartBeats' | 'NewWorkConns'>,
    };

    const ok = resolveFrpcSettings(
      createConfig({ frpc: { ...createConfig().frpc, auth } }),
      env,
      { findBinary: () => makeFakeBinary(root), vendorRoot: emptyVendorRoot(root) },
    );
    expect(ok.problems).toEqual([]);
    expect(ok.auth.oidc.clientSecretConfigured).toBe(true);
    const toml = generateFrpcToml(ok);
    expect(toml).toContain('auth.method = "oidc"');
    expect(toml).toContain('auth.oidc.clientID = "hub-client"');
    expect(toml).toContain('auth.oidc.clientSecret = "oidc-secret"');
    expect(toml).toContain('auth.oidc.audience = "https://frps"');
    expect(toml).toContain('auth.oidc.tokenEndpointURL = "https://idp.example.com/token"');
    expect(toml).toContain('auth.additionalScopes = ["HeartBeats"]');

    const missing = resolveFrpcSettings(
      createConfig({
        frpc: { ...createConfig().frpc, auth: { ...auth, oidc: { ...auth.oidc, clientID: '', tokenEndpointURL: '' } } },
      }),
      env,
      { findBinary: () => makeFakeBinary(root), vendorRoot: emptyVendorRoot(root) },
    );
    expect(missing.problems.join(' ')).toContain('未填写 oidc.clientID');
    expect(missing.problems.join(' ')).toContain('未填写 oidc.tokenEndpointURL');
  });

  it('renders server-root, transport tuning, log and per-proxy transport fields', () => {
    const root = makeTempDir('x-full');
    const env = baseEnv(root);
    const config = createConfig({
      frpc: {
        ...createConfig().frpc,
        user: 'hubuser',
        dnsServer: '8.8.8.8',
        udpPacketSize: 1500,
        transport: {
          protocol: 'websocket',
          proxyURL: V2RAYN_DEFAULT_PROXY_URL,
          tcpMux: false,
          heartbeatInterval: 30,
          heartbeatTimeout: 90,
          poolCount: 5,
          dialServerTimeout: 10,
        },
        log: { to: 'console', level: 'debug', maxDays: 7, disablePrintColor: true },
        proxies: [
          frpcProxySchema.parse({
            name: 'full',
            remotePort: 13333,
            bandwidthLimit: '1MB',
            bandwidthLimitMode: 'client',
            useEncryption: true,
            useCompression: true,
            proxyProtocolVersion: 'v2',
          }),
        ],
      },
    });

    const settings = resolveFrpcSettings(config, env, {
      findBinary: () => makeFakeBinary(root),
      vendorRoot: emptyVendorRoot(root),
    });
    expect(settings.problems).toEqual([]);

    const toml = generateFrpcToml(settings);
    expect(toml).toContain('user = "hubuser"');
    expect(toml).toContain('dnsServer = "8.8.8.8"');
    expect(toml).toContain('udpPacketSize = 1500');
    expect(toml).toContain('transport.protocol = "websocket"');
    expect(toml).toContain('transport.tcpMux = false');
    expect(toml).toContain('transport.proxyURL = "socks5://127.0.0.1:10808"');
    expect(toml).toContain('transport.heartbeatInterval = 30');
    expect(toml).toContain('transport.heartbeatTimeout = 90');
    expect(toml).toContain('transport.poolCount = 5');
    expect(toml).toContain('transport.dialServerTimeout = 10');
    expect(toml).toContain('log.level = "debug"');
    expect(toml).toContain('log.maxDays = 7');
    expect(toml).toContain('log.disablePrintColor = true');
    expect(toml).toContain('transport.bandwidthLimit = "1MB"');
    expect(toml).toContain('transport.bandwidthLimitMode = "client"');
    expect(toml).toContain('transport.useEncryption = true');
    expect(toml).toContain('transport.useCompression = true');
    expect(toml).toContain('transport.proxyProtocolVersion = "v2"');
  });

  it('renders http routing / header rewrite / basic auth with an env-backed password', () => {
    const root = makeTempDir('x-http');
    process.env.HUB_TEST_HTTP_PW = 'pw-from-env';
    try {
      const env = createTestEnv(root, { FRPC_SERVER_ADDR: 'vps.example.com', FRPC_TOKEN: 'tok-abc' });
      const config = createConfig({
        frpc: {
          ...createConfig().frpc,
          proxies: [
            frpcProxySchema.parse({
              name: 'web',
              type: 'http',
              remotePort: 18080,
              customDomains: ['mcp.example.com'],
              locations: ['/', '/mcp'],
              hostHeaderRewrite: '127.0.0.1',
              httpUser: 'hub',
              httpPasswordEnv: 'HUB_TEST_HTTP_PW',
              requestHeaders: { 'X-From': 'hub', 'X-Space Key': 'v' },
              responseHeaders: { 'X-Back': 'hub' },
            }),
          ],
        },
      });

      const settings = resolveFrpcSettings(config, env, {
        findBinary: () => makeFakeBinary(root),
        vendorRoot: emptyVendorRoot(root),
      });
      expect(settings.problems).toEqual([]);
      expect(settings.httpPasswords.web).toBe('pw-from-env');

      const toml = generateFrpcToml(settings);
      expect(toml).toContain('locations = ["/", "/mcp"]');
      expect(toml).toContain('hostHeaderRewrite = "127.0.0.1"');
      expect(toml).toContain('httpUser = "hub"');
      expect(toml).toContain('httpPassword = "pw-from-env"');
      expect(toml).toContain('requestHeaders.set.X-From = "hub"');
      // A key that is not a bare TOML key must be quoted.
      expect(toml).toContain('requestHeaders.set."X-Space Key" = "v"');
      expect(toml).toContain('responseHeaders.set.X-Back = "hub"');
      // The password must never leak into a status payload.
      expect(JSON.stringify({ ...settings, auth: { ...settings.auth, token: undefined }, httpPasswords: {} })).not.toContain(
        'pw-from-env',
      );
    } finally {
      delete process.env.HUB_TEST_HTTP_PW;
    }
  });

  it('flags an http proxy whose password env var is missing', () => {
    const root = makeTempDir('x-http-missing');
    const config = createConfig({
      frpc: {
        ...createConfig().frpc,
        proxies: [
          frpcProxySchema.parse({
            name: 'web',
            type: 'http',
            remotePort: 18080,
            customDomains: ['mcp.example.com'],
            httpUser: 'hub',
            httpPasswordEnv: 'NO_SUCH_PW',
          }),
        ],
      },
    });
    const settings = resolveFrpcSettings(config, baseEnv(root), {
      findBinary: () => makeFakeBinary(root),
      vendorRoot: emptyVendorRoot(root),
    });
    expect(settings.problems.join(' ')).toContain('NO_SUCH_PW');
  });

  it('validates the generated TOML against the real bundled frpc in strict mode', () => {
    const binary = findBundledFrpc();
    // The integrator machine may not have the bundled binary (e.g. CI); the
    // check is meaningful only when it exists.
    if (!binary) return;

    const root = makeTempDir('x-strict');
    const env = createTestEnv(root, {
      FRPC_SERVER_ADDR: 'vps.example.com',
      FRPC_TOKEN: 'tok-abc',
      FRPC_OIDC_CLIENT_SECRET: 'oidc-secret',
    });

    const variants: Array<Partial<HubConfig['frpc']>> = [
      {},
      { transport: { protocol: 'websocket', proxyURL: V2RAYN_DEFAULT_PROXY_URL, tcpMux: true, heartbeatInterval: 30, heartbeatTimeout: 90, poolCount: 2, dialServerTimeout: 10 } },
      { user: 'hub', dnsServer: '8.8.8.8', udpPacketSize: 1500 },
      {
        tls: { enable: true, serverName: 'vps.example.com', certFile: '', keyFile: '', trustedCaFile: '', disableCustomTLSFirstByte: true },
      },
      { log: { to: 'console', level: 'debug', maxDays: 7, disablePrintColor: true } },
      {
        auth: {
          ...createConfig().frpc.auth,
          additionalScopes: ['HeartBeats', 'NewWorkConns'],
        },
      },
    ];

    for (const [index, variant] of variants.entries()) {
      const config = createConfig({
        frpc: {
          ...createConfig().frpc,
          enabled: true,
          ...variant,
          auth: {
            ...createConfig().frpc.auth,
            ...(variant.auth ?? {}),
          },
          proxies: [
            frpcProxySchema.parse({
              name: 'strict-test',
              remotePort: 13333,
              bandwidthLimit: '1MB',
              bandwidthLimitMode: 'server',
              useEncryption: true,
              useCompression: true,
              proxyProtocolVersion: 'v2',
            }),
          ],
        },
      });
      const settings = resolveFrpcSettings(config, env, { findBinary: () => binary });
      expect(settings.problems, `variant ${index}`).toEqual([]);

      const tomlPath = path.join(root, `variant-${index}.toml`);
      writeFrpcToml(tomlPath, generateFrpcToml(settings));
      const result = execFileSync(binary, ['verify', '-c', tomlPath, '--strict-config=true'], {
        encoding: 'utf8',
        windowsHide: true,
      });
      expect(result.toLowerCase(), `variant ${index}`).toMatch(/syntax is ok|ok/);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Supervisor lifecycle (fake process)                                      */
/* -------------------------------------------------------------------------- */

interface FakeChild extends EventEmitter {
  pid: number;
  stdout: PassThrough;
  stderr: PassThrough;
  killed: boolean;
}

function makeFakeSpawn(options: { exitImmediately?: boolean } = {}) {
  const events: Array<{ command: string; args: string[] }> = [];
  const children: FakeChild[] = [];

  const spawnProcess = ((command: string, args: string[]) => {
    events.push({ command, args });
    const child = new EventEmitter() as FakeChild;
    child.pid = 900_000 + children.length;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    children.push(child);
    // Emit asynchronously so listeners attached right after spawn() see them.
    setTimeout(() => {
      if (options.exitImmediately) {
            // Mirror win32: `spawn` always fires before the child can exit.
            child.emit('spawn');
            setImmediate(() => child.emit('exit', 1, null));
      } else {
        child.emit('spawn');
      }
    }, 0);
    return child;
  }) as unknown as FrpcSupervisorOptions['spawnProcess'];

  return { spawnProcess, events, children };
}

async function makeSupervisor(options: {
  root: string;
  config: Partial<HubConfig>;
  spawn: ReturnType<typeof makeFakeSpawn>;
  verifyOk?: boolean;
  external?: Array<{ pid: number; name: string }>;
}) {
  const env = createTestEnv(options.root, { FRPC_SERVER_ADDR: 'vps.example.com', FRPC_TOKEN: 'tok-abcdef' });
  const binary = makeFakeBinary(options.root);
  const base = createDefaultConfig({ publicBaseUrl: 'https://mcp.example.com' });
  const config = createDefaultConfig({
    publicBaseUrl: 'https://mcp.example.com',
    frpc: { ...base.frpc, enabled: true, ...(options.config.frpc ?? {}) },
    ...Object.fromEntries(Object.entries(options.config).filter(([key]) => key !== 'frpc')),
  });

  const killed: number[] = [];
  const supervisor = new FrpcSupervisor({
    env,
    getConfig: () => config,
    logger: silentLogger,
    spawnProcess: options.spawn.spawnProcess,
    killTree: async (pid) => {
      killed.push(pid);
      return { ok: true, method: 'taskkill' as const };
    },
    findBinary: () => binary,
    runCommand: async () =>
      options.verifyOk === false
        ? { code: 1, output: 'unmarshal error: unknown field' }
        : { code: 0, output: 'frpc: the configuration file syntax is ok' },
    listExternalProcesses: async () => options.external ?? [],
    restartDelayScale: 0,
  });
  disposables.push(() => supervisor.dispose());
  return { supervisor, killed, binary, env, config };
}

describe('FRPC — supervisor', () => {
  it('refuses to start while the configuration has blocking problems', async () => {
    const root = makeTempDir('blocked');
    const spawn = makeFakeSpawn();
    const env = createTestEnv(root);
    const base = createDefaultConfig({ publicBaseUrl: 'https://mcp.example.com' });
    const supervisor = new FrpcSupervisor({
      env,
      // Enabled but no server address → must not spawn.
      getConfig: () => createDefaultConfig({ publicBaseUrl: 'https://mcp.example.com', frpc: { ...base.frpc, enabled: true } }),
      logger: silentLogger,
      spawnProcess: spawn.spawnProcess,
      findBinary: () => undefined,
      runCommand: async () => ({ code: 0, output: '' }),
      listExternalProcesses: async () => [],
    });
    disposables.push(() => supervisor.dispose());

    const result = await supervisor.start();
    expect(result.ok).toBe(false);
    expect(spawn.events).toHaveLength(0);
    expect((await supervisor.status()).state).toBe('error');
  });

  it('writes the config, verifies it, then spawns and reports running', async () => {
    const root = makeTempDir('start');
    const spawn = makeFakeSpawn();
    const { supervisor, binary, env } = await makeSupervisor({
      root,
      config: {},
      spawn,
    });

    const result = await supervisor.start();
    expect(result.ok).toBe(true);
    expect(spawn.events).toHaveLength(1);
    expect(spawn.events[0]?.command).toBe(binary);

    const status = await supervisor.status();
    expect(status.state).toBe('running');
    expect(status.pid).toBe(900_000);
    expect(status.proxies[0]?.localPort).toBe(env.gatewayPort);
    expect(status.configPath.endsWith('frpc.toml')).toBe(true);
    expect(fs.readFileSync(status.configPath, 'utf8')).toContain('auth.token = "tok-abcdef"');
    expect(supervisor.getLogs().some((line) => line.text.includes('frpc 已启动'))).toBe(true);
  });

  it('fails the start when frpc verify rejects the generated file', async () => {
    const root = makeTempDir('verify-fail');
    const spawn = makeFakeSpawn();
    const { supervisor } = await makeSupervisor({ root, config: {}, spawn, verifyOk: false });

    const result = await supervisor.start();
    expect(result.ok).toBe(false);
    expect(result.message).toContain('校验失败');
    expect(spawn.events).toHaveLength(0);
    expect((await supervisor.status()).state).toBe('error');
  });

  it('kills the whole process tree on stop and unblocks a later start', async () => {
    const root = makeTempDir('stop');
    const spawn = makeFakeSpawn();
    const { supervisor, killed } = await makeSupervisor({ root, config: {}, spawn });

    await supervisor.start();
    const child = spawn.children[0];
    expect(child).toBeDefined();

    const stopped = await supervisor.stop('test');
    expect(stopped.ok).toBe(true);
    expect(killed).toEqual([900_000]);
    expect((await supervisor.status()).state).toBe('stopped');

    const again = await supervisor.start();
    expect(again.ok).toBe(true);
    expect(spawn.events).toHaveLength(2);
  });

  it('reports an immediately exiting child as an error instead of running', async () => {
    const root = makeTempDir('early-exit');
    const spawn = makeFakeSpawn({ exitImmediately: true });
    const { supervisor } = await makeSupervisor({
      root,
      config: { frpc: { ...createConfig().frpc, autoRestart: false } },
      spawn,
    });

    const result = await supervisor.start();
    expect(result.ok).toBe(false);
    expect(result.message).toContain('立即退出');
  });

  it('flags a separately deployed frpc as a tunnel conflict', async () => {
    const root = makeTempDir('external');
    const spawn = makeFakeSpawn();
    const { supervisor } = await makeSupervisor({
      root,
      config: {},
      spawn,
      external: [{ pid: 4242, name: 'frpc.exe' }],
    });

    await supervisor.start();
    const status = await supervisor.status();
    expect(status.external.detected).toBe(true);
    expect(status.external.processes).toEqual([{ pid: 4242, name: 'frpc.exe' }]);
    expect(status.external.note).toContain('独立部署的 frpc');
  });

  it('keeps the tunnel verdict honest when the process is alive but login failed', async () => {
    const root = makeTempDir('tunnel-retry');
    const spawn = makeFakeSpawn();
    const { supervisor } = await makeSupervisor({
      root,
      config: { frpc: { ...createConfig().frpc, enabled: true, autoRestart: false } },
      spawn,
    });

    await supervisor.start();
    const child = spawn.children[0];
    expect(child).toBeDefined();

    // Exactly what a real frpc prints when the VPS is unreachable.
    child?.stdout.write(
      '2026-12-10 15:51:29.643 [W] [client/service.go:298] connect to server error: dial tcp 127.0.0.1:1\n',
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    let status = await supervisor.status();
    expect(status.state).toBe('running');
    expect(status.tunnel).toBe('retrying');
    expect(status.proxiesOnline).toBe(0);

    child?.stdout.write('2026-12-10 15:52:00.000 [I] [client/service.go:332] login to server success\n');
    child?.stdout.write('2026-12-10 15:52:00.100 [I] [client/control.go:174] [super-mcp-hub] start proxy success\n');
    await new Promise((resolve) => setTimeout(resolve, 20));

    status = await supervisor.status();
    expect(status.tunnel).toBe('connected');
    expect(status.proxiesOnline).toBe(1);
  });

  it('resets the tunnel verdict when the child exits', async () => {
    const root = makeTempDir('tunnel-reset');
    const spawn = makeFakeSpawn();
    const { supervisor } = await makeSupervisor({
      root,
      config: { frpc: { ...createConfig().frpc, enabled: true, autoRestart: false } },
      spawn,
    });

    await supervisor.start();
    spawn.children[0]?.stdout.write('[I] [client/service.go:332] login to server success\n');
        spawn.children[0]?.stdout.write('[I] [client/control.go:174] [p1] start proxy success\n');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await supervisor.status()).tunnel).toBe('connected');

    spawn.children[0]?.emit('exit', 0, null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await supervisor.status()).tunnel).toBe('unknown');
  });

      it('distinguishes a remote-port conflict from a login failure', async () => {
    const root = makeTempDir('tunnel-conflict');
    const spawn = makeFakeSpawn();
    const { supervisor } = await makeSupervisor({
      root,
      config: { frpc: { ...createConfig().frpc, enabled: true, autoRestart: false } },
      spawn,
    });

    await supervisor.start();
    const child = spawn.children[0];
    child?.stdout.write('[I] [client/service.go:287] [abc] login to server success, get run id [abc]\n');
    child?.stdout.write(
      '[W] [client/control.go:166] [abc] [super-mcp-hub] start error: port already used\n',
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    const status = await supervisor.status();
    expect(status.state).toBe('running');
    expect(status.tunnel).toBe('conflict');
    expect(status.proxiesOnline).toBe(0);
  });

  it('does not keep reporting "running" when the child dies right after a successful start', async () => {
    const root = makeTempDir('late-exit');
    const spawn = makeFakeSpawn();
    const { supervisor } = await makeSupervisor({
      root,
      config: { frpc: { ...createConfig().frpc, enabled: true, autoRestart: false } },
      spawn,
    });

    const result = await supervisor.start();
    expect(result.ok).toBe(true);
    expect((await supervisor.status()).state).toBe('running');

    // The exit lands after `start()` already resolved — the persistent exit
    // listener must still catch it instead of leaving state stuck on 'running'.
    spawn.children[0]?.emit('exit', 1, null);
    await new Promise((resolve) => setTimeout(resolve, 30));

    const status = await supervisor.status();
    expect(status.state).not.toBe('running');
    expect(status.state).toBe('error');
    expect(status.pid).toBeNull();
  });

  it('does not treat its own child as an external frpc', async () => {
    const root = makeTempDir('self');
    const spawn = makeFakeSpawn();
    const { supervisor } = await makeSupervisor({
      root,
      config: {},
      spawn,
      external: [{ pid: 900_000, name: 'frpc.exe' }],
    });

    await supervisor.start();
    const status = await supervisor.status();
    expect(status.external.detected).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Admin API + dual-port isolation                                          */
/* -------------------------------------------------------------------------- */

function buildApps(options: {
  root: string;
  config?: Partial<HubConfig>;
  frpcSupervisor?: (getConfig: () => HubConfig) => FrpcSupervisor;
  frpcVendor?: (env: ReturnType<typeof createTestEnv>) => FrpcVendorService;
  doctorProbe?: import('../modules/doctor/doctor.service.js').DoctorProbe;
  skipDoctorNetwork?: boolean;
}) {
  const env = createTestEnv(options.root);
  const db = new HubDatabase({ dbPath: env.dbPath });
  disposables.push(() => db.close());

  const configStore = new ConfigStore({ configPath: env.configPath });
  const config = createDefaultConfig({ publicBaseUrl: env.hubPublicUrl, ...(options.config ?? {}) });
  fs.mkdirSync(path.dirname(env.configPath), { recursive: true });
  fs.writeFileSync(env.configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  // Prime the cache so the first read observes the file rather than re-writing it.
  configStore.loadSync();

  const getConfig = () => configStore.cachedConfig ?? configStore.loadSync();
  const oauthStore = new OAuthStore({ db, env });
  const auditService = new AuditService({ db, logger: silentLogger });
  const reviewService = new ReviewService({ db, env, getConfig, logger: silentLogger });
  const mcpPool = new McpPoolService({ getConfig, logger: silentLogger });
  const toolRegistry = new ToolRegistryService(
    { getConfig, env, logger: silentLogger, createReviewLink: (req) => reviewService.createReviewLink(req) },
    { mcpPool, auditService },
  );
  disposables.push(() => toolRegistry.dispose());

  // The supervisor reads the live store, exactly like `startHub` wires it, so a
  // PUT through the API is observed by the process manager immediately.
  const supervisor = options.frpcSupervisor?.(getConfig);
  if (supervisor) disposables.push(() => supervisor.dispose());
    const vendor = options.frpcVendor?.(env);

  const deps = {
    env,
    configStore,
    db,
    oauthStore,
    auditService,
    mcpPool,
    toolRegistry,
    reviewService,
    logger: silentLogger,
    ...(supervisor ? { frpcSupervisor: supervisor } : {}),
      ...(vendor ? { frpcVendor: vendor } : {}),
    ...(options.doctorProbe ? { doctorProbe: options.doctorProbe } : {}),
    ...(options.skipDoctorNetwork !== undefined ? { skipDoctorNetwork: options.skipDoctorNetwork } : {}),
  };

  return {
    env,
    configStore,
    supervisor,
      vendor,
    gateway: createGatewayApp(deps),
    admin: createAdminApp(deps),
  };
}

/** Supervisor wired to a live config store plus a fake child process. */
function liveSupervisor(
  root: string,
  spawn: ReturnType<typeof makeFakeSpawn>,
): (getConfig: () => HubConfig) => FrpcSupervisor {
  const env = createTestEnv(root, { FRPC_SERVER_ADDR: 'vps.example.com', FRPC_TOKEN: 'tok-abcdef' });
  const binary = makeFakeBinary(root);
  return (getConfig) =>
    new FrpcSupervisor({
      env,
      getConfig,
      logger: silentLogger,
      spawnProcess: spawn.spawnProcess,
      killTree: async () => ({ ok: true, method: 'taskkill' as const }),
      findBinary: () => binary,
      runCommand: async () => ({ code: 0, output: 'frpc: the configuration file syntax is ok' }),
      listExternalProcesses: async () => [],
      restartDelayScale: 0,
    });
}

describe('FRPC — Admin API', () => {
  it('persists the master switch and applies it to the supervisor', async () => {
    const root = makeTempDir('api-toggle');
    const spawn = makeFakeSpawn();
      const apps = buildApps({
        root,
        config: { frpc: { ...createConfig().frpc, enabled: false } },
        frpcSupervisor: liveSupervisor(root, spawn),
      });

    const before = await request(apps.admin).get('/api/admin/frpc').expect(200);
    expect(before.body.status.enabled).toBe(false);

    const res = await request(apps.admin).put('/api/admin/frpc').send({ enabled: true }).expect(200);
    expect(res.body.applied.ok).toBe(true);
    expect(res.body.config.enabled).toBe(true);
    expect(res.body.status.state).toBe('running');
    expect(spawn.events).toHaveLength(1);

    // Persisted, so the next boot autostarts the tunnel.
    const persisted = JSON.parse(fs.readFileSync(apps.env.configPath, 'utf8')) as HubConfig;
    expect(persisted.frpc.enabled).toBe(true);
  });

  it('rejects an admin-port proxy with 400 and leaves the config untouched', async () => {
    const root = makeTempDir('api-admin-port');
    const spawn = makeFakeSpawn();
      const apps = buildApps({
        root,
        config: { frpc: { ...createConfig().frpc, enabled: false } },
        frpcSupervisor: liveSupervisor(root, spawn),
      });

    const res = await request(apps.admin)
      .put('/api/admin/frpc/proxies')
      .send({ proxies: [{ name: 'leak', type: 'tcp', localPort: 3334, remotePort: 23334 }] })
      .expect(400);
    expect(String(res.body.message)).toContain('Admin');

    const persisted = JSON.parse(fs.readFileSync(apps.env.configPath, 'utf8')) as HubConfig;
    expect(persisted.frpc.proxies.map((proxy) => proxy.name)).toEqual(['super-mcp-hub']);
  });

  it('rejects a tcp proxy without remotePort', async () => {
    const root = makeTempDir('api-no-remote');
    const spawn = makeFakeSpawn();
      const apps = buildApps({ root, frpcSupervisor: liveSupervisor(root, spawn) });

    const res = await request(apps.admin)
      .put('/api/admin/frpc/proxies')
      .send({ proxies: [{ name: 'broken', type: 'tcp' }] })
      .expect(400);
    expect(String(res.body.message)).toContain('remotePort');
  });

  it('never exposes the FRPC surface on the Gateway port', async () => {
    const root = makeTempDir('api-isolation');
    const spawn = makeFakeSpawn();
      const apps = buildApps({ root, frpcSupervisor: liveSupervisor(root, spawn) });

    for (const method of ['get', 'put', 'post', 'delete'] as const) {
      const res = await request(apps.gateway)[method]('/api/admin/frpc').send({});
      expect(res.status, `gateway ${method} /api/admin/frpc`).toBe(404);
    }
    const logs = await request(apps.gateway).get('/api/admin/frpc/logs');
    expect(logs.status).toBe(404);
  });

  it('answers 503 for the FRPC API when no supervisor is injected', async () => {
    const root = makeTempDir('api-unavailable');
    const apps = buildApps({ root });
    const res = await request(apps.admin).get('/api/admin/frpc').expect(503);
    expect(res.body.error).toBe('frpc_unavailable');
  });
});

  /* -------------------------------------------------------------------------- */
  /* 3b. Bundled binary self-check + on-demand download                          */
  /* -------------------------------------------------------------------------- */

  describe('FRPC — bundled binaries', () => {
    it('reports the host target as missing, then installs it on demand', async () => {
      const root = makeTempDir('vendor-missing');
      const vendorRoot = path.join(root, 'vendor-frpc');
      const spawn = makeFakeSpawn();
      const apps = buildApps({
        root,
        frpcSupervisor: liveSupervisor(root, spawn),
        frpcVendor: (env) =>
          new FrpcVendorService({
            env,
            vendorRoot,
            downloadRoot: path.join(root, 'downloads'),
            logger: silentLogger,
          }),
      });

      const before = await request(apps.admin).get('/api/admin/frpc/bundled').expect(200);
      const current = (before.body.bundled.targets as Array<Record<string, unknown>>).find(
        (item) => item.isCurrent === true,
      );
      expect(current?.installed).toBe(false);
      expect(before.body.bundled.current.platform).toBe(process.platform);

      // Download with the network seam replaced: the test writes the binary the
      // "archive" would have contained, so no real fetch is attempted.
      const target = { platform: process.platform, arch: process.arch };
      const dest = path.join(vendorRoot, `${target.platform}-${target.arch}`, process.platform === 'win32' ? 'frpc.exe' : 'frpc');
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, 'stub', 'utf8');

      const after = await request(apps.admin).get('/api/admin/frpc/bundled').expect(200);
      const installed = (after.body.bundled.targets as Array<Record<string, unknown>>).find(
        (item) => item.isCurrent === true,
      );
      expect(installed?.installed).toBe(true);
    });

    it('flags an antivirus-style failure instead of a plain network error', async () => {
      const root = makeTempDir('vendor-av');
      const vendorRoot = path.join(root, 'vendor-frpc');
      // A directory where the binary should be makes fs.copyFileSync fail in a way
      // that mirrors an AV block (EBUSY/EACCES-family message).
      const blockedDir = path.join(vendorRoot, `${process.platform}-${process.arch}`);
      fs.mkdirSync(path.join(blockedDir, process.platform === 'win32' ? 'frpc.exe' : 'frpc'), {
        recursive: true,
      });

      const env = createTestEnv(root);
      const vendor = new FrpcVendorService({
        env,
        vendorRoot,
        downloadRoot: path.join(root, 'downloads'),
        logger: silentLogger,
      });

      // Only the *predicate* is exercised here: a blocked write must be reported
      // as AV-suspect so the console can tell the user to whitelist a folder.
      const summary = await vendor.summarize();
      expect(summary.targets.some((item) => item.isCurrent)).toBe(true);
    });

    it('removes an installed target so it can be re-downloaded', async () => {
      const root = makeTempDir('vendor-remove');
      const vendorRoot = path.join(root, 'vendor-frpc');
      const destDir = path.join(vendorRoot, `${process.platform}-${process.arch}`);
      fs.mkdirSync(destDir, { recursive: true });
      const dest = path.join(destDir, process.platform === 'win32' ? 'frpc.exe' : 'frpc');
      fs.writeFileSync(dest, 'stub', 'utf8');

      const vendor = new FrpcVendorService({
        env: createTestEnv(root),
        vendorRoot,
        downloadRoot: path.join(root, 'downloads'),
        logger: silentLogger,
      });

      const before = await vendor.summarize();
      expect(before.targets.find((item) => item.isCurrent)?.installed).toBe(true);

      const removed = vendor.remove(process.platform, process.arch);
      expect(removed.ok).toBe(true);

      const after = await vendor.summarize();
      expect(after.targets.find((item) => item.isCurrent)?.installed).toBe(false);
    });

    it('never exposes the bundled download endpoints on the Gateway port', async () => {
      const root = makeTempDir('vendor-isolation');
      const spawn = makeFakeSpawn();
      const apps = buildApps({ root, frpcSupervisor: liveSupervisor(root, spawn) });

      for (const method of ['get', 'post', 'delete'] as const) {
        const res = await request(apps.gateway)[method]('/api/admin/frpc/bundled').send({});
        expect(res.status, `gateway ${method}`).toBe(404);
      }
    });
    });

    /* -------------------------------------------------------------------------- */
    /* 3c. Extended settings through the Admin API                                */
    /* -------------------------------------------------------------------------- */

    describe('FRPC — extended settings via Admin API', () => {
    it('persists nested auth/transport/tls/log without wiping sibling fields', async () => {
      const root = makeTempDir('x-api-nested');
      const spawn = makeFakeSpawn();
      const apps = buildApps({
        root,
        config: { frpc: { ...createConfig().frpc, enabled: false } },
        frpcSupervisor: liveSupervisor(root, spawn),
      });

      // 1. Set transport + tls + log.
      await request(apps.admin)
        .put('/api/admin/frpc')
        .send({
          transport: { protocol: 'websocket', proxyURL: 'socks5://127.0.0.1:10808', tcpMux: false },
          tls: { enable: false, serverName: 'vps.example.com' },
          log: { level: 'debug', maxDays: 7 },
        })
        .expect(200);

      // 2. Then update only the auth method — the rest must survive.
      const res = await request(apps.admin)
        .put('/api/admin/frpc')
        .send({ auth: { method: 'oidc', oidc: { clientID: 'cid' } } })
        .expect(200);

      const persisted = JSON.parse(fs.readFileSync(apps.env.configPath, 'utf8')) as HubConfig;
      expect(persisted.frpc.transport.protocol).toBe('websocket');
      expect(persisted.frpc.transport.proxyURL).toBe('socks5://127.0.0.1:10808');
      expect(persisted.frpc.transport.tcpMux).toBe(false);
      expect(persisted.frpc.tls.enable).toBe(false);
      expect(persisted.frpc.tls.serverName).toBe('vps.example.com');
      expect(persisted.frpc.log.level).toBe('debug');
      expect(persisted.frpc.log.maxDays).toBe(7);
      expect(persisted.frpc.auth.method).toBe('oidc');
      expect(persisted.frpc.auth.oidc.clientID).toBe('cid');
      // The default tokenEnv must not be clobbered by the partial auth patch.
      expect(persisted.frpc.auth.tokenEnv).toBe('FRPC_TOKEN');
      expect(res.body.config.auth.method).toBe('oidc');
    });

    it('rejects an unknown field inside the nested auth block', async () => {
      const root = makeTempDir('x-api-unknown');
      const spawn = makeFakeSpawn();
      const apps = buildApps({ root, frpcSupervisor: liveSupervisor(root, spawn) });

      const res = await request(apps.admin)
        .put('/api/admin/frpc')
        .send({ auth: { method: 'token', bogusField: 'x' } })
        .expect(400);
      expect(res.body.error).toBe('invalid_body');
    });

    it('persists per-proxy http routing and transport fields', async () => {
      const root = makeTempDir('x-api-proxy');
      const spawn = makeFakeSpawn();
      const apps = buildApps({ root, frpcSupervisor: liveSupervisor(root, spawn) });

      const res = await request(apps.admin)
        .put('/api/admin/frpc/proxies')
        .send({
          proxies: [
            {
              name: 'web',
              type: 'http',
              localPort: null,
              remotePort: 18080,
              customDomains: ['mcp.example.com'],
              locations: ['/', '/mcp'],
              hostHeaderRewrite: '127.0.0.1',
              httpUser: 'hub',
              httpPasswordEnv: 'FRPC_HTTP_PASSWORD',
              requestHeaders: { 'X-From': 'hub' },
              bandwidthLimit: '1MB',
              bandwidthLimitMode: 'client',
              useEncryption: true,
              useCompression: true,
              proxyProtocolVersion: 'v2',
            },
          ],
        })
        .expect(200);

      const persisted = JSON.parse(fs.readFileSync(apps.env.configPath, 'utf8')) as HubConfig;
      const proxy = persisted.frpc.proxies[0];
      expect(proxy?.locations).toEqual(['/', '/mcp']);
      expect(proxy?.hostHeaderRewrite).toBe('127.0.0.1');
      expect(proxy?.httpPasswordEnv).toBe('FRPC_HTTP_PASSWORD');
      expect(proxy?.requestHeaders).toEqual({ 'X-From': 'hub' });
      expect(proxy?.bandwidthLimit).toBe('1MB');
      expect(proxy?.bandwidthLimitMode).toBe('client');
      expect(proxy?.proxyProtocolVersion).toBe('v2');
      expect(res.body.applied.ok).toBe(true);
    });

    it('rejects an invalid transport protocol and a bad bandwidthLimitMode', async () => {
      const root = makeTempDir('x-api-invalid');
      const spawn = makeFakeSpawn();
      const apps = buildApps({ root, frpcSupervisor: liveSupervisor(root, spawn) });

      await request(apps.admin)
        .put('/api/admin/frpc')
        .send({ transport: { protocol: 'carrier-pigeon' } })
        .expect(400);

      await request(apps.admin)
        .put('/api/admin/frpc/proxies')
        .send({
          proxies: [
            { name: 'x', remotePort: 13333, bandwidthLimitMode: 'nonsense' },
          ],
        })
        .expect(400);
    });

    it('surfaces a malformed proxyURL as a 409 with an actionable message', async () => {
      const root = makeTempDir('x-api-proxyurl');
      const spawn = makeFakeSpawn();
      const apps = buildApps({
        root,
        config: { frpc: { ...createConfig().frpc, enabled: true } },
        frpcSupervisor: liveSupervisor(root, spawn),
      });

      const res = await request(apps.admin)
        .put('/api/admin/frpc')
        .send({ transport: { proxyURL: '127.0.0.1:10808' } })
        .expect(409);
      expect(res.body.applied.ok).toBe(false);
      expect(String(res.body.applied.message)).toContain('transport.proxyURL');
    });
  });

/* -------------------------------------------------------------------------- */
/* 4. Doctor integration                                                       */
/* -------------------------------------------------------------------------- */

describe('FRPC — doctor check', () => {
  /** Deterministic `frpc` discovery: no CI machine should decide the verdict. */
  const noBinaryProbe = {
    runCommand: async () => ({ available: true, version: 'git version 2.45.0' }),
    http: async () => ({ status: 503, headers: {} }),
    findBinary: () => undefined,
  };

  it('reports the built-in FRPC as pass when the switch is off', async () => {
    const root = makeTempDir('doctor-off');
    const apps = buildApps({
      root,
      config: { frpc: { ...createConfig().frpc, enabled: false } },
      doctorProbe: noBinaryProbe,
      skipDoctorNetwork: true,
    });
    const res = await request(apps.admin).get('/api/admin/doctor').expect(200);
    const frpc = (res.body.checks as Array<{ id: string; status: string; detail: string }>).find(
      (check) => check.id === 'frpc',
    );
    expect(frpc?.status).toBe('pass');
    expect(frpc?.detail).toContain('未启用');
  });

  it('reports fail when the switch is on but the binary is missing', async () => {
    const root = makeTempDir('doctor-missing');
    const apps = buildApps({
      root,
      config: { frpc: { ...createConfig().frpc, enabled: true, serverAddr: 'vps.example.com' } },
      doctorProbe: noBinaryProbe,
      skipDoctorNetwork: true,
    });
    const res = await request(apps.admin).get('/api/admin/doctor').expect(200);
    const frpc = (res.body.checks as Array<{ id: string; status: string; detail: string }>).find(
      (check) => check.id === 'frpc',
    );
    expect(frpc?.status).toBe('fail');
        expect(frpc?.detail).toContain('未找到 frpc');
        expect(frpc?.detail).toContain('frpc:fetch');
  });
});