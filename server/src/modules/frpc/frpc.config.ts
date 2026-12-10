/**
 * Pure configuration layer for the built-in FRP client.
 *
 * Two jobs, both side-effect free so they can be unit-tested without spawning
 * anything:
 *   1. `resolveFrpcSettings` merges `hub.config.json` → `.env` → defaults and
 *      reports blocking problems / warnings.
 *   2. `generateFrpcToml` renders the `frpc.toml` that the supervisor hands to
 *      the real binary.
 *
 * Security invariants enforced here (not in the router, so every entry point —
 * Admin API, boot autostart, doctor — is covered):
 *   - the Admin port (3334) can never be mapped to the public FRP server;
 *   - the auth token only ever comes from `.env` and is never echoed back.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  FrpcAuthConfig,
  FrpcConfig,
  FrpcLogConfig,
  FrpcProxyConfig,
  FrpcTlsConfig,
  FrpcTransportConfig,
  HubConfig,
} from '../../core/config.store.js';
import type { HubEnv } from '../../core/env.js';

export type FrpcBinarySource = 'bundled' | 'config' | 'env' | 'path' | 'missing';

/**
 * Directory that ships the bundled frpc builds, one sub-directory per
 * `<platform>-<arch>` target (e.g. `win32-x64/frpc.exe`, `linux-arm64/frpc`).
 *
 * Both `server/src/modules/frpc/` (tsx) and `server/dist/modules/frpc/` (built)
 * are exactly two levels below `server/`, so three `..` hops land on
 * `server/vendor/frpc` in either mode — no per-build copy step needed.
 */
export const BUNDLED_FRPC_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'vendor',
  'frpc',
);

/** `<platform>-<arch>` directory name of a bundled target. */
export function bundledTargetDir(platform: string, arch: string): string {
  return `${platform}-${arch}`;
}

/**
 * Absolute path of the bundled executable for a target, whether or not it
 * exists on disk (existence is checked by `findBundledFrpc`).
 */
export function bundledFrpcPath(platform: string, arch: string): string {
  const name = platform === 'win32' ? 'frpc.exe' : 'frpc';
  return path.join(BUNDLED_FRPC_ROOT, bundledTargetDir(platform, arch), name);
}

export interface ResolvedFrpcProxy {
  name: string;
  type: FrpcProxyConfig['type'];
  localIP: string;
  localPort: number;
  remotePort?: number;
  customDomains: string[];
  subdomain?: string;
  secretKey?: string;
  locations: string[];
  hostHeaderRewrite: string;
  httpUser: string;
    /** Name of the `.env` variable holding the http basic-auth password. */
    httpPasswordEnv: string;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  bandwidthLimit: string;
  bandwidthLimitMode?: 'client' | 'server';
  useEncryption: boolean;
  useCompression: boolean;
  proxyProtocolVersion: '' | 'v1' | 'v2';
}

/** Resolved `auth` block; secrets are looked up from `.env` at render time. */
export interface ResolvedFrpcAuth {
  method: 'token' | 'oidc';
  /** Name of the `.env` variable holding the token. */
  tokenEnv: string;
  token?: string;
  tokenConfigured: boolean;
  additionalScopes: Array<'HeartBeats' | 'NewWorkConns'>;
  oidc: {
    clientID: string;
    clientSecretEnv: string;
    clientSecret?: string;
    clientSecretConfigured: boolean;
    audience: string;
    tokenEndpointURL: string;
  };
}

export interface ResolvedFrpcTransport {
  protocol: 'tcp' | 'quic' | 'kcp' | 'websocket';
  proxyURL: string;
  tcpMux: boolean;
  heartbeatInterval: number;
  heartbeatTimeout: number;
  poolCount: number;
  dialServerTimeout: number;
}

export interface ResolvedFrpcTls {
  enable: boolean;
  serverName: string;
  certFile: string;
  keyFile: string;
  trustedCaFile: string;
  disableCustomTLSFirstByte: boolean;
}

export interface ResolvedFrpcLog {
  to: string;
  level: 'trace' | 'debug' | 'info' | 'warn' | 'error';
  maxDays: number;
  disablePrintColor: boolean;
}

export interface FrpcSettings {
  binaryPath: string;
  binarySource: FrpcBinarySource;
  serverAddr: string;
  serverPort: number;
  /** `user` prefix advertised to frps (empty = default). */
  user: string;
  dnsServer: string;
  udpPacketSize: number;
  configPath: string;
  strictConfig: boolean;
  autoRestart: boolean;
  auth: ResolvedFrpcAuth;
  transport: ResolvedFrpcTransport;
  tls: ResolvedFrpcTls;
  log: ResolvedFrpcLog;
  /**
   * Kept for backwards compatibility with the first FRPC release of the Hub;
   * mirrors `transport.protocol`.
   */
  transportProtocol: FrpcTransportConfig['protocol'];
  /** Mirrors `tls.enable`. */
  tlsEnable: boolean;
  /** `true` when the auth token is resolvable; the value itself never leaves here. */
  tokenConfigured: boolean;
  token?: string;
  enabled: boolean;
  proxies: ResolvedFrpcProxy[];
    /** proxy name → resolved http basic-auth password (never sent to the browser). */
    httpPasswords: Record<string, string>;
  /** Blocking issues — the supervisor refuses to spawn while any is present. */
  problems: string[];
  /** Non-blocking advisories surfaced in the console. */
  warnings: string[];
}

/** Default log level for the child process; `console` so we can capture it. */
export const FRPC_LOG_LEVEL = 'info';

/** v2rayN / v2rayA ship a SOCKS inbound on this port by default. */
export const V2RAYN_DEFAULT_PROXY_URL = 'socks5://127.0.0.1:10808';

const PROXY_URL_PATTERN = /^(socks5h?|http|https):\/\/(?:[^@\s/]+@)?[^\s/]+$/i;

const WINDOWS_EXECUTABLE_EXTENSIONS = ['.exe', '.cmd', '.bat', ''];

/** Escapes a value for a TOML basic string (`"..."`). */
export function tomlString(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
  return `"${escaped}"`;
}

function pathDelimiter(): string {
  return process.platform === 'win32' ? ';' : ':';
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns the bundled `frpc` for the running platform/arch, or `undefined`.
 *
 * The Hub ships its own FRP client so the user never has to install one; the
 * lookup is purely `process.platform` + `process.arch`, which makes the same
 * install work on Windows (`.exe`), Linux and macOS.
 */
export function findBundledFrpc(
  options: { platform?: NodeJS.Platform; arch?: string; vendorRoot?: string } = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const root = options.vendorRoot ?? BUNDLED_FRPC_ROOT;
  const name = platform === 'win32' ? 'frpc.exe' : 'frpc';
  const candidate = path.join(root, bundledTargetDir(platform, arch), name);
  return isExecutableFile(candidate) ? candidate : undefined;
}

/**
 * Locates `frpc` without spawning a shell. Order:
 *   1. piped-in `explicit` path (config `binaryPath` / `FRPC_BIN`) — an explicit
 *      user choice always wins, because it is the escape hatch for "I want my
 *      own build";
 *   2. the bundled binary for the current platform/arch;
 *   3. `PATH`.
 *
 * Returns `undefined` when nothing usable is found so the caller can report a
 * precise "not found" instead of a spawn error.
 */
export function findFrpcBinary(
  explicit: string | undefined,
  options: { platform?: NodeJS.Platform; pathValue?: string; arch?: string; vendorRoot?: string; preferBundled?: boolean } = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  const extensions = platform === 'win32' ? WINDOWS_EXECUTABLE_EXTENSIONS : [''];
  const hasExplicit = explicit !== undefined && explicit.trim() !== '';

  if (hasExplicit && !options.preferBundled) {
    const normalized = path.normalize(explicit.trim());
    if (isExecutableFile(normalized)) return normalized;
    if (extensions.length > 1) {
      for (const ext of extensions) {
        if (ext === '') continue;
        const candidate = `${normalized}${ext}`;
        if (isExecutableFile(candidate)) return candidate;
      }
    }
    return undefined;
  }

  const bundled = findBundledFrpc({
    platform,
    ...(options.arch !== undefined ? { arch: options.arch } : {}),
    ...(options.vendorRoot !== undefined ? { vendorRoot: options.vendorRoot } : {}),
  });
  if (bundled) return bundled;

  if (hasExplicit) {
    const normalized = path.normalize(explicit.trim());
    if (isExecutableFile(normalized)) return normalized;
    return undefined;
  }

  const pathValue = options.pathValue ?? process.env.PATH ?? '';
  for (const dir of pathValue.split(pathDelimiter())) {
    if (dir.trim() === '') continue;
    for (const ext of extensions) {
      const candidate = path.join(dir, `frpc${ext}`);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * Rejects any proxy that would publish the Admin port.
 *
 * Exported so the Admin API can validate a *candidate* proxy list before it is
 * persisted — a bad entry must be a 400, not a config that silently refuses to
 * start at the next boot.
 */
export function validateProxyTargets(
  proxies: ResolvedFrpcProxy[],
  env: Pick<HubEnv, 'gatewayPort' | 'adminPort'>,
): string[] {
  const problems: string[] = [];
  for (const proxy of proxies) {
    if (proxy.localPort === env.adminPort) {
      problems.push(
        `代理 "${proxy.name}" 指向 Admin 端口 ${env.adminPort}：管理端口绝不对外映射（双端口隔离红线）。`,
      );
    }
  }
  return problems;
}

/** Maps a config proxy to its resolved form, binding Gateway port by default. */
export function resolveProxy(proxy: FrpcProxyConfig, gatewayPort: number): ResolvedFrpcProxy {
  const resolved: ResolvedFrpcProxy = {
    name: proxy.name,
    type: proxy.type,
    localIP: proxy.localIP,
    localPort: proxy.localPort ?? gatewayPort,
    customDomains: [...proxy.customDomains],
    locations: [...proxy.locations],
    hostHeaderRewrite: proxy.hostHeaderRewrite,
    httpUser: proxy.httpUser,
        httpPasswordEnv: proxy.httpPasswordEnv,
    requestHeaders: { ...proxy.requestHeaders },
    responseHeaders: { ...proxy.responseHeaders },
    bandwidthLimit: proxy.bandwidthLimit,
    useEncryption: proxy.useEncryption,
    useCompression: proxy.useCompression,
    proxyProtocolVersion: proxy.proxyProtocolVersion,
  };
  if (proxy.remotePort !== undefined) resolved.remotePort = proxy.remotePort;
  if (proxy.subdomain !== undefined) resolved.subdomain = proxy.subdomain;
  if (proxy.secretKey !== undefined) resolved.secretKey = proxy.secretKey;
  if (proxy.bandwidthLimitMode !== undefined) resolved.bandwidthLimitMode = proxy.bandwidthLimitMode;
  return resolved;
}

/**
 * Resolves a named `.env` secret.
 *
 * Secrets are addressed by *variable name* (`auth.tokenEnv`), so the config file
 * never contains them. `process.env` already holds everything `loadDotEnv()`
 * read, and the two documented aliases keep the UI working with no setup.
 */
export function resolveEnvSecret(
  name: string,
  env: HubEnv,
  source: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const key = name.trim();
  if (key === '') return undefined;
  const fromProcess = source[key];
  if (typeof fromProcess === 'string' && fromProcess.trim() !== '') return fromProcess.trim();
  if (key === 'FRPC_TOKEN') return env.frpcToken;
  if (key === 'FRPC_OIDC_CLIENT_SECRET') return env.frpcOidcClientSecret;
  return undefined;
}

/**
 * Merges the persisted FRPC block with `.env` and defaults.
 *
 * Precedence: `hub.config.json` > `.env` > built-in default. Connection secrets
 * are `.env`-only by design, so there is no `frpc.token` config field at all.
 */
export function resolveFrpcSettings(
  config: HubConfig,
  env: HubEnv,
  options: {
    findBinary?: typeof findFrpcBinary;
    platform?: NodeJS.Platform;
    arch?: string;
    vendorRoot?: string;
  } = {},
): FrpcSettings {
  const frpc = config.frpc;
  const findBinary = options.findBinary ?? findFrpcBinary;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const problems: string[] = [];
  const warnings: string[] = [];

  const configuredBinary = frpc.binaryPath.trim() !== '' ? frpc.binaryPath : env.frpcBinary;
  const bundledPath = findBundledFrpc({
    platform,
    arch,
    ...(options.vendorRoot !== undefined ? { vendorRoot: options.vendorRoot } : {}),
  });

  // An explicit path is an opt-out of the bundled build; otherwise the binary
  // that ships with the Hub always wins, so a fresh install just works.
  const located = findBinary(configuredBinary, {
    platform,
    arch,
    ...(options.vendorRoot !== undefined ? { vendorRoot: options.vendorRoot } : {}),
  });

  let binarySource: FrpcBinarySource;
  if (located === undefined) {
    binarySource = 'missing';
  } else if (located === bundledPath) {
    binarySource = 'bundled';
  } else if (frpc.binaryPath.trim() !== '') {
    binarySource = 'config';
  } else if (env.frpcBinary !== undefined) {
    binarySource = 'env';
  } else {
    binarySource = 'path';
  }

  const binaryPath = located ?? configuredBinary ?? '';
  if (located === undefined) {
    problems.push(
      configuredBinary
        ? `找不到 frpc 可执行文件：${configuredBinary}`
        : `未找到 frpc：内置 ${bundledTargetDir(platform, arch)} 版本缺失，且 PATH 中没有 frpc.exe。请运行 npm run frpc:fetch 补齐内置版本。`,
    );
  } else if (binarySource !== 'bundled') {
    warnings.push(
      `当前使用外部 frpc（${binarySource === 'config' ? 'hub.config.json 的 binaryPath' : binarySource === 'env' ? '.env 的 FRPC_BIN' : 'PATH'}），未使用内置版本。清空该配置即可回退到内置 frpc。`,
    );
  }

  const serverAddr = frpc.serverAddr.trim() !== '' ? frpc.serverAddr.trim() : (env.frpcServerAddr ?? '');
  if (serverAddr === '') {
    problems.push('找不到 FRP 服务器地址：请在 .env 设置 FRPC_SERVER_ADDR，或在控制台填写 serverAddr。');
  }

  const serverPort = frpc.serverPort !== 0 ? frpc.serverPort : (env.frpcServerPort ?? 7000);

  const configPath =
    frpc.configPath.trim() !== ''
      ? path.isAbsolute(frpc.configPath)
        ? path.normalize(frpc.configPath)
        : path.resolve(env.dataDir, frpc.configPath)
      : path.join(env.dataDir, 'frpc', 'frpc.toml');

  const proxies: ResolvedFrpcProxy[] = frpc.proxies
    .filter((proxy) => proxy.enabled)
    .map((proxy) => resolveProxy(proxy, env.gatewayPort));

  if (proxies.length === 0) {
    problems.push('没有任何启用的 FRP 代理：至少需要一条 [[proxies]] 才能建立隧道。');
  }

    problems.push(...validateProxyTargets(proxies, env));
  for (const proxy of proxies) {
        if (proxy.localPort !== env.gatewayPort && proxy.localPort !== env.adminPort) {
      warnings.push(
        `代理 "${proxy.name}" 指向 ${proxy.localPort}，而不是 Gateway 端口 ${env.gatewayPort}；请确认这是有意为之。`,
      );
    }
  }

  if (!env.frpcToken) {
    warnings.push('未配置 FRPC_TOKEN：只有不带鉴权的 FRP 服务器才能连接成功。');
  }

    /* --- auth ------------------------------------------------------------- */
    const tokenEnv = frpc.auth.tokenEnv.trim() !== '' ? frpc.auth.tokenEnv.trim() : 'FRPC_TOKEN';
    const token = resolveEnvSecret(tokenEnv, env);
    const clientSecretEnv =
      frpc.auth.oidc.clientSecretEnv.trim() !== ''
        ? frpc.auth.oidc.clientSecretEnv.trim()
        : 'FRPC_OIDC_CLIENT_SECRET';
    const clientSecret = resolveEnvSecret(clientSecretEnv, env);

    const auth: ResolvedFrpcAuth = {
      method: frpc.auth.method,
      tokenEnv,
      tokenConfigured: token !== undefined,
      ...(token !== undefined ? { token } : {}),
      additionalScopes: [...frpc.auth.additionalScopes],
      oidc: {
        clientID: frpc.auth.oidc.clientID,
        clientSecretEnv,
        clientSecretConfigured: clientSecret !== undefined,
        ...(clientSecret !== undefined ? { clientSecret } : {}),
        audience: frpc.auth.oidc.audience,
        tokenEndpointURL: frpc.auth.oidc.tokenEndpointURL,
      },
    };

    if (auth.method === 'token') {
      if (token === undefined) {
        problems.push(
          `鉴权方式为 token，但 .env 中找不到 ${tokenEnv}：请在 .env 设置该变量，或把 auth.method 改为 oidc。`,
        );
      }
    } else {
      if (auth.oidc.clientID.trim() === '') problems.push('鉴权方式为 OIDC，但未填写 oidc.clientID。');
      if (auth.oidc.tokenEndpointURL.trim() === '') {
        problems.push('鉴权方式为 OIDC，但未填写 oidc.tokenEndpointURL。');
      }
      if (clientSecret === undefined) {
        warnings.push(`OIDC 未配置客户端密钥：请在 .env 设置 ${clientSecretEnv}（公共客户端可忽略）。`);
      }
    }

    /* --- transport -------------------------------------------------------- */
    const proxyURL = frpc.transport.proxyURL.trim();
    if (proxyURL !== '' && !PROXY_URL_PATTERN.test(proxyURL)) {
      // frpc itself accepts a bad scheme and only fails at dial time, so the
      // mistake is caught here where we can still produce an actionable message.
      problems.push(
        `transport.proxyURL 格式不合法："${proxyURL}"。支持 socks5:// / http:// / https://，例如 ${V2RAYN_DEFAULT_PROXY_URL}。`,
      );
    }

    const transport: ResolvedFrpcTransport = {
      protocol: frpc.transport.protocol,
      proxyURL,
      tcpMux: frpc.transport.tcpMux,
      heartbeatInterval: frpc.transport.heartbeatInterval,
      heartbeatTimeout: frpc.transport.heartbeatTimeout,
      poolCount: frpc.transport.poolCount,
      dialServerTimeout: frpc.transport.dialServerTimeout,
    };

    /* --- tls -------------------------------------------------------------- */
    const tls: ResolvedFrpcTls = {
      enable: frpc.tls.enable,
      serverName: frpc.tls.serverName.trim(),
      certFile: frpc.tls.certFile.trim(),
      keyFile: frpc.tls.keyFile.trim(),
      trustedCaFile: frpc.tls.trustedCaFile.trim(),
      disableCustomTLSFirstByte: frpc.tls.disableCustomTLSFirstByte,
    };
    const hasCert = tls.certFile !== '' || tls.keyFile !== '';
    if (hasCert && (tls.certFile === '' || tls.keyFile === '')) {
      problems.push('mTLS 需要同时配置 certFile 与 keyFile。');
    }
    for (const [label, file] of [
      ['certFile', tls.certFile],
      ['keyFile', tls.keyFile],
      ['trustedCaFile', tls.trustedCaFile],
    ] as const) {
      if (file === '') continue;
      const resolved = path.isAbsolute(file) ? file : path.resolve(env.dataDir, file);
      if (!fs.existsSync(resolved)) {
        problems.push(`TLS ${label} 不存在：${resolved}`);
      }
    }

  const httpPasswords: Record<string, string> = {};
    for (const proxy of proxies) {
      if (proxy.httpPasswordEnv.trim() === '') continue;
      const secret = resolveEnvSecret(proxy.httpPasswordEnv, env);
      if (secret === undefined) {
        problems.push(`代理 "${proxy.name}" 的 httpPasswordEnv 指向 ${proxy.httpPasswordEnv}，但 .env 中没有该变量。`);
        continue;
      }
      httpPasswords[proxy.name] = secret;
    }

    return {
    binaryPath,
    binarySource,
    serverAddr,
    serverPort,
      user: frpc.user,
      dnsServer: frpc.dnsServer,
      udpPacketSize: frpc.udpPacketSize,
    configPath,
    strictConfig: frpc.strictConfig,
    autoRestart: frpc.autoRestart,
      auth,
      transport,
      tls,
      log: {
        to: frpc.log.to.trim() === '' ? 'console' : frpc.log.to.trim(),
        level: frpc.log.level,
        maxDays: frpc.log.maxDays,
        disablePrintColor: frpc.log.disablePrintColor,
      },
      transportProtocol: transport.protocol,
      tlsEnable: tls.enable,
      tokenConfigured: auth.tokenConfigured,
      ...(auth.token !== undefined ? { token: auth.token } : {}),
    enabled: frpc.enabled,
    proxies,
        httpPasswords,
    problems,
    warnings,
  };
}

/** A stable fingerprint of everything that changes the generated TOML. */
export function frpcSettingsFingerprint(settings: FrpcSettings): string {
  return JSON.stringify({
    binaryPath: settings.binaryPath,
    serverAddr: settings.serverAddr,
    serverPort: settings.serverPort,
      user: settings.user,
      dnsServer: settings.dnsServer,
      udpPacketSize: settings.udpPacketSize,
    configPath: settings.configPath,
    strictConfig: settings.strictConfig,
      auth: settings.auth,
      transport: settings.transport,
      tls: settings.tls,
      log: settings.log,
    proxies: settings.proxies,
  });
}

  function renderProxy(proxy: ResolvedFrpcProxy, httpPassword: string | undefined): string[] {
  const lines = [
    '[[proxies]]',
    `name = ${tomlString(proxy.name)}`,
    `type = ${tomlString(proxy.type)}`,
    `localIP = ${tomlString(proxy.localIP)}`,
    `localPort = ${proxy.localPort}`,
  ];
  if (proxy.remotePort !== undefined) lines.push(`remotePort = ${proxy.remotePort}`);
  if (proxy.customDomains.length > 0) {
    lines.push(`customDomains = [${proxy.customDomains.map(tomlString).join(', ')}]`);
  }
  if (proxy.subdomain !== undefined) lines.push(`subdomain = ${tomlString(proxy.subdomain)}`);
  if (proxy.secretKey !== undefined) lines.push(`secretKey = ${tomlString(proxy.secretKey)}`);

    // http / https
    if (proxy.locations.length > 0) {
      lines.push(`locations = [${proxy.locations.map(tomlString).join(', ')}]`);
    }
    if (proxy.hostHeaderRewrite !== '') {
      lines.push(`hostHeaderRewrite = ${tomlString(proxy.hostHeaderRewrite)}`);
    }
    if (proxy.httpUser !== '') lines.push(`httpUser = ${tomlString(proxy.httpUser)}`);
    if (httpPassword !== undefined) lines.push(`httpPassword = ${tomlString(httpPassword)}`);

    for (const [prefix, headers] of [
      ['requestHeaders', proxy.requestHeaders],
      ['responseHeaders', proxy.responseHeaders],
    ] as const) {
      for (const [key, value] of Object.entries(headers)) {
        if (value === '') continue;
        lines.push(`${prefix}.set.${tomlKey(key)} = ${tomlString(value)}`);
      }
    }

    // per-proxy transport
    if (proxy.bandwidthLimit !== '') {
      lines.push(`transport.bandwidthLimit = ${tomlString(proxy.bandwidthLimit)}`);
    }
    if (proxy.bandwidthLimitMode !== undefined) {
      lines.push(`transport.bandwidthLimitMode = ${tomlString(proxy.bandwidthLimitMode)}`);
    }
    if (proxy.useEncryption) lines.push('transport.useEncryption = true');
    if (proxy.useCompression) lines.push('transport.useCompression = true');
    if (proxy.proxyProtocolVersion !== '') {
      lines.push(`transport.proxyProtocolVersion = ${tomlString(proxy.proxyProtocolVersion)}`);
    }
  return lines;
}

/** Quotes a TOML dotted key segment only when it is not a bare key. */
function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);
}

/**
 * Renders the `frpc.toml` consumed by the child process.
 *
 * Field names were verified one by one against the bundled `frpc 0.61.1` in
 * `--strict-config=true` mode, so an unknown key can never slip in.
 */
export function generateFrpcToml(settings: FrpcSettings): string {
  const lines: string[] = [
    '# Generated by Super MCP Hub — do not edit by hand.',
    '# Secrets are injected from .env at write time and never stored elsewhere.',
    `serverAddr = ${tomlString(settings.serverAddr)}`,
    `serverPort = ${settings.serverPort}`,
  ];
  if (settings.user !== '') lines.push(`user = ${tomlString(settings.user)}`);
  if (settings.dnsServer !== '') lines.push(`dnsServer = ${tomlString(settings.dnsServer)}`);
  if (settings.udpPacketSize > 0) lines.push(`udpPacketSize = ${settings.udpPacketSize}`);
  // The Hub usually starts before (or without) a reachable VPS. Default frpc
  // exits permanently on a failed login, which would leave the tunnel down
  // until someone restarts it by hand — retrying forever is what we want here.
  lines.push('loginFailExit = false', '');

  // --- auth ---------------------------------------------------------------
  lines.push(`auth.method = ${tomlString(settings.auth.method)}`);
  if (settings.auth.method === 'token') {
    lines.push(`auth.token = ${tomlString(settings.auth.token ?? '')}`);
  } else {
    lines.push(
      `auth.oidc.clientID = ${tomlString(settings.auth.oidc.clientID)}`,
      `auth.oidc.clientSecret = ${tomlString(settings.auth.oidc.clientSecret ?? '')}`,
    );
    if (settings.auth.oidc.audience !== '') {
      lines.push(`auth.oidc.audience = ${tomlString(settings.auth.oidc.audience)}`);
    }
    lines.push(`auth.oidc.tokenEndpointURL = ${tomlString(settings.auth.oidc.tokenEndpointURL)}`);
  }
  if (settings.auth.additionalScopes.length > 0) {
    lines.push(`auth.additionalScopes = [${settings.auth.additionalScopes.map(tomlString).join(', ')}]`);
  }
  lines.push('');

  // --- transport ----------------------------------------------------------
  lines.push(`transport.protocol = ${tomlString(settings.transport.protocol)}`);
  lines.push(`transport.tcpMux = ${settings.transport.tcpMux ? 'true' : 'false'}`);
  if (settings.transport.proxyURL !== '') {
    lines.push(`transport.proxyURL = ${tomlString(settings.transport.proxyURL)}`);
  }
  if (settings.transport.heartbeatInterval > 0) {
    lines.push(`transport.heartbeatInterval = ${settings.transport.heartbeatInterval}`);
  }
  if (settings.transport.heartbeatTimeout > 0) {
    lines.push(`transport.heartbeatTimeout = ${settings.transport.heartbeatTimeout}`);
  }
  if (settings.transport.poolCount > 0) {
    lines.push(`transport.poolCount = ${settings.transport.poolCount}`);
  }
  if (settings.transport.dialServerTimeout > 0) {
    lines.push(`transport.dialServerTimeout = ${settings.transport.dialServerTimeout}`);
  }
  lines.push('');

  // --- transport.tls ------------------------------------------------------
  lines.push(
    `transport.tls.enable = ${settings.tls.enable ? 'true' : 'false'}`,
    `transport.tls.disableCustomTLSFirstByte = ${settings.tls.disableCustomTLSFirstByte ? 'true' : 'false'}`,
  );
  if (settings.tls.serverName !== '') {
    lines.push(`transport.tls.serverName = ${tomlString(settings.tls.serverName)}`);
  }
  if (settings.tls.certFile !== '') {
    lines.push(`transport.tls.certFile = ${tomlString(settings.tls.certFile)}`);
    lines.push(`transport.tls.keyFile = ${tomlString(settings.tls.keyFile)}`);
  }
  if (settings.tls.trustedCaFile !== '') {
    lines.push(`transport.tls.trustedCaFile = ${tomlString(settings.tls.trustedCaFile)}`);
  }
  lines.push('');

  // --- log ----------------------------------------------------------------
  lines.push(
    `log.to = ${tomlString(settings.log.to)}`,
    `log.level = ${tomlString(settings.log.level)}`,
    `log.maxDays = ${settings.log.maxDays}`,
  );
  if (settings.log.disablePrintColor) lines.push('log.disablePrintColor = true');
  lines.push('');

  for (const proxy of settings.proxies) {
      lines.push(...renderProxy(proxy, settings.httpPasswords[proxy.name]), '');
  }

  return lines.join('\n');
}

/**
 * Writes the TOML atomically (tmp file + rename) so a crash can never leave a
 * half-written config that `frpc` would reject at the next boot.
 */
export function writeFrpcToml(configPath: string, contents: string): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmp = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, contents, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(tmp, configPath);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}