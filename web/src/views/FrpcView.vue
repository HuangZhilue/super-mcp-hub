<script setup lang="ts">
/**
 * Built-in FRPC console.
 *
 * The master switch persists `frpc.enabled` in `hub.config.json` and applies it
 * immediately: the child starts/stops with the Hub from then on. The FRP auth
 * token never reaches this page — it lives in `.env` only, and the UI just shows
 * whether it is configured.
 */
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import {
  Activity,
  CircleCheck,
  Copy,
  Download,
  Loader,
  Network,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Save,
  ShieldAlert,
  Square,
  Terminal,
  Trash2,
  TriangleAlert,
  Wifi,
  X,
} from 'lucide-vue-next';

import {
  api,
  describeError,
  type FrpcBundledTarget,
  type FrpcConfigPayload,
  type FrpcLogLine,
  type FrpcProxyInput,
  type FrpcSnapshot,
} from '@/api/client';
import ToggleSwitch from '@/components/ToggleSwitch.vue';
import { hub, pushToast } from '@/composables/useHub';

/** Editor row: every field is always present so `v-model` stays simple. */
interface ProxyDraft {
  name: string;
  type: NonNullable<FrpcProxyInput['type']>;
  localIP: string;
  localPort: number | null;
  remotePort: number | null;
  customDomains: string[];
  subdomain: string | null;
  secretKey: string | null;
  enabled: boolean;
  locations: string[];
  hostHeaderRewrite: string;
  httpUser: string;
  httpPasswordEnv: string;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  bandwidthLimit: string;
  bandwidthLimitMode: 'client' | 'server' | null;
  useEncryption: boolean;
  useCompression: boolean;
  proxyProtocolVersion: '' | 'v1' | 'v2';
}

const snapshot = ref<FrpcSnapshot | null>(null);
const loading = ref(true);
const busy = ref('');
const verifyOutput = ref<string | null>(null);
const error = ref<string | null>(null);

const form = reactive({
  binaryPath: '',
  serverAddr: '',
  serverPort: 7000,
  user: '',
  dnsServer: '',
  udpPacketSize: 0,
  autoRestart: true,
  strictConfig: false,
  auth: {
    method: 'token' as 'token' | 'oidc',
    tokenEnv: 'FRPC_TOKEN',
    additionalScopes: [] as Array<'HeartBeats' | 'NewWorkConns'>,
    oidc: {
      clientID: '',
      clientSecretEnv: 'FRPC_OIDC_CLIENT_SECRET',
      audience: '',
      tokenEndpointURL: '',
    },
  },
  transport: {
    protocol: 'tcp' as 'tcp' | 'quic' | 'kcp' | 'websocket',
    proxyURL: '',
    tcpMux: true,
    heartbeatInterval: 0,
    heartbeatTimeout: 0,
    poolCount: 0,
    dialServerTimeout: 0,
  },
  tls: {
    enable: true,
    serverName: '',
    certFile: '',
    keyFile: '',
    trustedCaFile: '',
    disableCustomTLSFirstByte: false,
  },
  log: {
    to: 'console',
    level: 'info' as 'trace' | 'debug' | 'info' | 'warn' | 'error',
    maxDays: 3,
    disablePrintColor: false,
  },
});

/** v2rayN's default SOCKS inbound, used by the one-click toggle. */
const V2RAYN_PROXY_URL = 'socks5://127.0.0.1:10808';

const settings = reactive({ section: 'basic' as 'basic' | 'auth' | 'transport' | 'tls' | 'log' });

const proxies = ref<ProxyDraft[]>([]);
const dirty = ref(false);
const downloade = ref('');
const downloadError = ref<string | null>(null);
const copied = ref(false);
let pollTimer: ReturnType<typeof setInterval> | null = null;

const status = computed(() => snapshot.value?.status ?? null);
const logs = computed<FrpcLogLine[]>(() => snapshot.value?.logs ?? []);
const bundled = computed(() => snapshot.value?.bundled ?? null);
const gatewayPort = computed(() => snapshot.value?.env?.gatewayPort ?? hub.status?.ports.gateway ?? 3333);

/** Self-check: does this host have a usable bundled frpc right now? */
const bundledReady = computed(() => {
  const info = bundled.value;
  if (!info) return status.value?.bundledAvailable === true;
  return info.targets.some((item) => item.isCurrent && item.installed && item.version !== null);
});

const currentTarget = computed<FrpcBundledTarget | null>(
  () => bundled.value?.targets.find((item) => item.isCurrent) ?? null,
);

const installing = computed(() => downloade.value !== '');

const enabled = computed(() => status.value?.enabled ?? false);
const stateTone = computed(() => {
  // "Process alive but login failing" must never look green.
  if (status.value?.state === 'running' && status.value.tunnel === 'connected') return 'badge-ok';
  switch (status.value?.state) {
    case 'running':
      return status.value.tunnel === 'conflict' || status.value.tunnel === 'partial' ? 'badge-bad' : 'badge-warn';
    case 'starting':
      return 'badge-warn';
    case 'error':
      return 'badge-bad';
    default:
      return 'badge-idle';
  }
});
const stateLabel = computed(() => {
  if (status.value?.state === 'running') {
    switch (status.value.tunnel) {
      case 'connected':
        return '隧道已连通';
      case 'partial':
        return '部分代理失败';
      case 'conflict':
        return '端口冲突';
      case 'retrying':
        return '登录失败重试中';
      default:
        return '进程运行中';
    }
  }
  switch (status.value?.state) {
    case 'starting':
      return '启动中';
    case 'error':
      return '异常';
    case 'disabled':
      return '未启用';
    default:
      return '已停止';
  }
});

const tunnelLabel = computed(() => {
  if (status.value?.tunnel === 'connected') {
    return `${status.value.proxiesOnline} / ${status.value.proxies.length} 个代理在线`;
  }
  switch (status.value?.tunnel) {
    case 'partial':
      return '已登录，但有代理注册失败';
    case 'conflict':
      return '远程端口被其他 frpc 占用';
    case 'retrying':
      return '未登录（持续重试）';
    default:
      return '尚未确认';
  }
});

const uptimeLabel = computed(() => {
  const ms = status.value?.uptimeMs;
  if (ms === null || ms === undefined) return '—';
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return h > 0 ? `${h}h ${m}m` : m > 0 ? `${m}m ${s}s` : `${s}s`;
});

const binarySourceLabel = computed(() => {
  switch (status.value?.binarySource) {
    case 'bundled':
      return `内置版本（${status.value.bundledTarget}）`;
    case 'config':
      return '来自 hub.config.json 的 binaryPath';
    case 'env':
      return '来自 .env (FRPC_BIN)';
    case 'path':
      return '来自系统 PATH';
    default:
      return '未找到';
  }
});

function applySnapshot(data: FrpcSnapshot): void {
  snapshot.value = data;
  const cfg = data.status;
  form.binaryPath = cfg.binaryPath;
  form.serverAddr = cfg.serverAddr;
  form.serverPort = cfg.serverPort;
  form.user = cfg.user ?? '';
  form.dnsServer = cfg.dnsServer ?? '';
  form.udpPacketSize = cfg.udpPacketSize ?? 0;
  form.autoRestart = cfg.autoRestart;
  form.strictConfig = cfg.strictConfig;

  if (cfg.auth) {
    form.auth.method = cfg.auth.method;
    form.auth.tokenEnv = cfg.auth.tokenEnv || 'FRPC_TOKEN';
    form.auth.additionalScopes = [...(cfg.auth.additionalScopes ?? [])];
    form.auth.oidc.clientID = cfg.auth.oidc?.clientID ?? '';
    form.auth.oidc.clientSecretEnv = cfg.auth.oidc?.clientSecretEnv || 'FRPC_OIDC_CLIENT_SECRET';
    form.auth.oidc.audience = cfg.auth.oidc?.audience ?? '';
    form.auth.oidc.tokenEndpointURL = cfg.auth.oidc?.tokenEndpointURL ?? '';
  }
  if (cfg.transport) {
    Object.assign(form.transport, cfg.transport);
  }
  if (cfg.tls) {
    Object.assign(form.tls, cfg.tls);
  }
  if (cfg.log) {
    Object.assign(form.log, cfg.log);
  }

  proxies.value = cfg.proxies.map((proxy) => ({
    name: proxy.name,
    type: proxy.type ?? 'tcp',
    localIP: proxy.localIP ?? '127.0.0.1',
    localPort: proxy.localPort ?? null,
    remotePort: proxy.remotePort ?? null,
    customDomains: [...(proxy.customDomains ?? [])],
    subdomain: proxy.subdomain ?? null,
    secretKey: proxy.secretKey ?? null,
    enabled: proxy.enabled !== false,
    locations: [...(proxy.locations ?? [])],
    hostHeaderRewrite: proxy.hostHeaderRewrite ?? '',
    httpUser: proxy.httpUser ?? '',
    httpPasswordEnv: proxy.httpPasswordEnv ?? '',
    requestHeaders: { ...(proxy.requestHeaders ?? {}) },
    responseHeaders: { ...(proxy.responseHeaders ?? {}) },
    bandwidthLimit: proxy.bandwidthLimit ?? '',
    bandwidthLimitMode: proxy.bandwidthLimitMode ?? null,
    useEncryption: proxy.useEncryption === true,
    useCompression: proxy.useCompression === true,
    proxyProtocolVersion: proxy.proxyProtocolVersion ?? '',
  }));
  dirty.value = false;
}

/** `FRPC_TOKEN` / OIDC secret presence, straight from the read-only status. */
const tokenConfigured = computed(() => status.value?.tokenConfigured ?? false);
const oidcSecretConfigured = computed(() => status.value?.authOidcSecretConfigured ?? false);

async function load(options: { silent?: boolean } = {}): Promise<void> {
  if (!options.silent) loading.value = true;
  try {
    const data = await api.frpc();
    // Never clobber unsaved edits on a background poll.
    if (options.silent && dirty.value) {
      snapshot.value = { ...data, logs: data.logs };
    } else {
      applySnapshot(data);
    }
    error.value = null;
  } catch (err) {
    error.value = describeError(err);
  } finally {
    loading.value = false;
  }
}

/* -------------------------------------------------------------------------- */
/* Master switch                                                              */
/* -------------------------------------------------------------------------- */

async function toggleEnabled(next: boolean): Promise<void> {
  busy.value = 'toggle';
  try {
    const result = await api.updateFrpc({ enabled: next });
    if (result.applied.ok) {
      pushToast('ok', next ? '内置 FRPC 已启用，将随主程序启动' : '内置 FRPC 已关闭');
    } else {
      pushToast('warn', result.applied.message);
    }
        await load({ silent: true });
  } catch (err) {
    pushToast('bad', `切换内置 FRPC 失败：${describeError(err)}`);
    await load({ silent: true });
  } finally {
    busy.value = '';
  }
}

/* -------------------------------------------------------------------------- */
/* Settings + proxies                                                         */
/* -------------------------------------------------------------------------- */

function markDirty(): void {
  dirty.value = true;
}

async function saveSettings(): Promise<void> {
  busy.value = 'settings';
  try {
    const result = await api.updateFrpc({
      binaryPath: form.binaryPath.trim(),
      serverAddr: form.serverAddr.trim(),
      serverPort: Number(form.serverPort) || 0,
      user: form.user.trim(),
      dnsServer: form.dnsServer.trim(),
      udpPacketSize: Number(form.udpPacketSize) || 0,
      autoRestart: form.autoRestart,
      strictConfig: form.strictConfig,
      auth: {
        method: form.auth.method,
        tokenEnv: form.auth.tokenEnv.trim() || 'FRPC_TOKEN',
        additionalScopes: [...form.auth.additionalScopes],
        oidc: {
          clientID: form.auth.oidc.clientID.trim(),
          clientSecretEnv: form.auth.oidc.clientSecretEnv.trim() || 'FRPC_OIDC_CLIENT_SECRET',
          audience: form.auth.oidc.audience.trim(),
          tokenEndpointURL: form.auth.oidc.tokenEndpointURL.trim(),
        },
      },
      transport: { ...form.transport, proxyURL: form.transport.proxyURL.trim() },
      tls: {
        ...form.tls,
        serverName: form.tls.serverName.trim(),
        certFile: form.tls.certFile.trim(),
        keyFile: form.tls.keyFile.trim(),
        trustedCaFile: form.tls.trustedCaFile.trim(),
      },
      log: { ...form.log, to: form.log.to.trim() || 'console' },
    });
    await load({ silent: true });
    pushToast(result.applied.ok ? 'ok' : 'warn', result.applied.message);
  } catch (err) {
    pushToast('bad', `保存连接设置失败：${describeError(err)}`);
  } finally {
    busy.value = '';
  }
}

/** One-click v2rayN proxy: fill in the default SOCKS inbound. */
function useV2raynProxy(): void {
  form.transport.proxyURL = V2RAYN_PROXY_URL;
  markDirty();
}

function clearProxyUrl(): void {
  form.transport.proxyURL = '';
  markDirty();
}

function toggleScope(scope: 'HeartBeats' | 'NewWorkConns', on: boolean): void {
  const set = new Set(form.auth.additionalScopes);
  if (on) set.add(scope);
  else set.delete(scope);
  form.auth.additionalScopes = [...set] as Array<'HeartBeats' | 'NewWorkConns'>;
  markDirty();
}

function addProxy(): void {
  const base = `proxy-${proxies.value.length + 1}`;
  proxies.value = [
    ...proxies.value,
    {
      name: base,
      type: 'tcp',
      localIP: '127.0.0.1',
      localPort: gatewayPort.value,
      remotePort: 13333,
      customDomains: [],
      subdomain: null,
      secretKey: null,
      enabled: true,
      locations: [],
      hostHeaderRewrite: '',
      httpUser: '',
      httpPasswordEnv: '',
      requestHeaders: {},
      responseHeaders: {},
      bandwidthLimit: '',
      bandwidthLimitMode: null,
      useEncryption: false,
      useCompression: false,
      proxyProtocolVersion: '',
    },
  ];
  markDirty();
}

function removeProxy(index: number): void {
  proxies.value = proxies.value.filter((_, i) => i !== index);
  markDirty();
}

/** Renders a header map as `k: v` lines and back — avoids 2 more inputs per key. */
function headersToText(headers: Record<string, string>): string {
  return Object.entries(headers)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n');
}

function textToHeaders(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const separator = trimmed.indexOf(':');
    if (separator <= 0) continue;
    const key = trimmed.slice(0, separator).trim();
    const value = trimmed.slice(separator + 1).trim();
    if (key !== '') out[key] = value;
  }
  return out;
}

async function saveProxies(): Promise<void> {
  // Strip UI-only/undefined keys so the server-side schema stays strict-friendly.
  const payload = proxies.value.map((proxy) => ({
    ...proxy,
    localPort: proxy.localPort ?? null,
    remotePort: proxy.remotePort ?? null,
    subdomain: proxy.subdomain ?? null,
    secretKey: proxy.secretKey ?? null,
    bandwidthLimitMode: proxy.bandwidthLimitMode ?? null,
    httpPasswordEnv: proxy.httpPasswordEnv ?? '',
  }));
  busy.value = 'proxies';
  try {
    const result = await api.updateFrpcProxies(payload);
    dirty.value = false;
    await load({ silent: true });
    pushToast(result.applied.ok ? 'ok' : 'warn', result.applied.message);
  } catch (err) {
    pushToast('bad', `保存代理失败：${describeError(err)}`);
  } finally {
    busy.value = '';
  }
}

/* -------------------------------------------------------------------------- */
/* Process control                                                            */
/* -------------------------------------------------------------------------- */

async function runAction(action: 'start' | 'stop' | 'restart'): Promise<void> {
  busy.value = action;
  try {
    const result =
      action === 'start'
        ? await api.startFrpc()
        : action === 'stop'
          ? await api.stopFrpc()
          : await api.restartFrpc();
    await load({ silent: true });
    pushToast(result.ok ? 'ok' : 'warn', result.message);
  } catch (err) {
    pushToast('bad', `${action} 失败：${describeError(err)}`);
  } finally {
    busy.value = '';
  }
}

async function verify(): Promise<void> {
  busy.value = 'verify';
  try {
    const result = await api.verifyFrpc();
    verifyOutput.value = result.output || '(无输出)';
        await load({ silent: true });
    pushToast(result.ok ? 'ok' : 'bad', result.ok ? 'frpc 配置校验通过' : 'frpc 配置校验失败');
  } catch (err) {
    pushToast('bad', `校验失败：${describeError(err)}`);
  } finally {
    busy.value = '';
  }
}

async function clearLogs(): Promise<void> {
  try {
    await api.clearFrpcLogs();
    snapshot.value = snapshot.value ? { ...snapshot.value, logs: [] } : snapshot.value;
  } catch (err) {
    pushToast('bad', `清空日志失败：${describeError(err)}`);
  }
}

async function downloadTarget(target: FrpcBundledTarget): Promise<void> {
  downloade.value = target.target;
  downloadError.value = null;
  try {
    const result = await api.downloadFrpcBundled(target.platform, target.arch);
    if (result.ok) {
      pushToast('ok', result.message);
    } else {
      downloadError.value = result.message;
      pushToast(result.antivirusSuspect ? 'bad' : 'warn', result.message);
    }
    await load({ silent: true });
  } catch (err) {
    downloadError.value = describeError(err);
    pushToast('bad', `下载失败：${describeError(err)}`);
  } finally {
    downloade.value = '';
  }
}

async function removeTarget(target: FrpcBundledTarget): Promise<void> {
  try {
    await api.removeFrpcBundled(target.platform, target.arch);
    pushToast('info', `已删除 ${target.target}`);
    await load({ silent: true });
  } catch (err) {
    pushToast('bad', `删除失败：${describeError(err)}`);
  }
}

function formatSize(bytes: number | null): string {
  if (bytes === null || bytes === 0) return '—';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function copyText(value: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value);
    copied.value = true;
    window.setTimeout(() => (copied.value = false), 1_500);
    pushToast('ok', `${label} 已复制`);
  } catch {
    pushToast('warn', '复制失败，请手动选择文本');
  }
}

function logTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
}

onMounted(async () => {
  await load();
  pollTimer = setInterval(() => void load({ silent: true }), 5_000);
});

onBeforeUnmount(() => {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
});

defineExpose({ load });
</script>

<template>
  <div class="min-w-0 space-y-4">
    <div class="flex flex-wrap items-start justify-between gap-2">
      <div class="min-w-0">
        <h1 class="text-base font-semibold tracking-tight">内置 FRPC 隧道</h1>
        <p class="text-2xs text-ink-400">
          让 Hub 自己托管 FRP 客户端：打开开关后
          <span class="mono">frpc</span> 随主程序启动、随主程序退出，并把 Gateway 端口映射到 VPS。
          鉴权 token 只能来自 <span class="mono">.env</span>。
        </p>
      </div>
      <div class="flex items-center gap-2">
        <span class="badge" :class="stateTone">
          <Activity :size="11" />{{ stateLabel }}
        </span>
        <button class="btn btn-xs" :disabled="loading" @click="load()">
          <RefreshCw :size="12" :class="loading ? 'animate-spin' : ''" />刷新
        </button>
      </div>
    </div>

    <p v-if="error" class="rounded-md border border-bad/40 bg-bad/10 px-3 py-2 text-xs text-bad">
      {{ error }}
    </p>

    <!-- Master switch -->
    <section class="panel">
      <div class="panel-head">
        <h2 class="panel-title">
          <Network :size="15" class="text-accent" />
          内置 FRPC 总开关
        </h2>
        <ToggleSwitch
          :value="enabled"
          size="md"
          on-label="启用"
          off-label="关闭"
          @change="(value) => void toggleEnabled(value)"
        />
      </div>
      <div class="grid min-w-0 gap-3 px-4 py-3 md:grid-cols-2">
        <div class="rounded-lg border border-ink-700 bg-ink-900 px-3 py-3">
          <p class="text-2xs uppercase tracking-wider text-ink-400">进程状态</p>
          <div class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span class="inline-flex items-center gap-1">
                        <Wifi :size="12" :class="status?.tunnel === 'connected' ? 'text-ok' : 'text-ink-500'" />
                        {{ tunnelLabel }}
            </span>
                      <span class="text-ink-500">PID <span class="mono">{{ status?.pid ?? '—' }}</span></span>
            <span class="text-ink-500">运行 <span class="mono">{{ uptimeLabel }}</span></span>
            <span class="text-ink-500">重启 <span class="mono">{{ status?.restarts ?? 0 }}</span> 次</span>
            <span v-if="status?.lastExitCode !== null && status?.lastExitCode !== undefined" class="text-ink-500">
              退出码 <span class="mono">{{ status?.lastExitCode }}</span>
            </span>
          </div>
                    <p v-if="status?.tunnel === 'retrying'" class="mt-1 text-2xs text-warn">
                      进程存活但未登录成功：frpc 正在按 <span class="mono">loginFailExit = false</span> 持续重试，请检查服务器地址 / 端口 / token。
                    </p>
                    <p v-if="status?.tunnel === 'conflict'" class="mt-1 text-2xs text-bad">
                      远程端口已被其他 frpc 占用（
                      <span class="mono">port already used</span>
                      ）：本机独立部署的 frpc 会抢占同一隧道，请停掉其中一个或改用不同的
                      <span class="mono">remotePort</span>。
                    </p>
                    <p v-else-if="status?.tunnel === 'partial'" class="mt-1 text-2xs text-warn">
                      已登录 FRP 服务器，但至少有一个代理注册失败，详见下方日志。
                    </p>
          <p v-if="status?.lastError" class="mt-1 text-2xs text-bad">{{ status.lastError }}</p>
          <p v-if="status?.nextRestartAt" class="mt-1 text-2xs text-warn">
            {{ Math.max(0, Math.round((status.nextRestartAt - (snapshot?.status.startedAt ?? 0)) / 1000)) }}s
            后自动重启
          </p>
        </div>

        <div class="rounded-lg border border-ink-700 bg-ink-900 px-3 py-3">
          <p class="text-2xs uppercase tracking-wider text-ink-400">可执行文件与服务器</p>
          <div class="mt-1 space-y-1 text-xs text-ink-300">
            <p class="flex min-w-0 items-center gap-1.5">
              <span class="shrink-0 text-2xs text-ink-500">frpc</span>
              <code class="mono min-w-0 flex-1 truncate text-2xs" :title="status?.binaryPath">
                {{ status?.binaryPath || '未找到 frpc' }}
              </code>
              <span class="badge badge-idle shrink-0">{{ status?.binaryVersion ?? '—' }}</span>
            </p>
            <p class="text-2xs text-ink-500">{{ binarySourceLabel }}</p>
            <p
              v-if="status && !status.bundledAvailable"
              class="rounded border border-warn/40 bg-warn/10 px-2 py-1 text-2xs text-warn"
            >
              内置 <span class="mono">{{ status.bundledTarget }}</span> 版本缺失：先运行
              <span class="mono">npm run frpc:fetch</span>，或在下方手动指定 frpc 路径。
            </p>
            <p class="flex min-w-0 items-center gap-1.5">
              <span class="shrink-0 text-2xs text-ink-500">服务器</span>
              <code class="mono min-w-0 flex-1 truncate">
                {{ status?.serverAddr || '(未配置)' }}:{{ status?.serverPort }}
              </code>
            </p>
            <p class="flex flex-wrap items-center gap-1.5">
              <span class="badge" :class="status?.tokenConfigured ? 'badge-ok' : 'badge-warn'">
                {{ status?.tokenConfigured ? 'FRPC_TOKEN 已配置' : 'FRPC_TOKEN 未配置' }}
              </span>
              <span class="badge badge-idle">TLS {{ status?.tlsEnable ? '开' : '关' }}</span>
            </p>
          </div>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-2 border-t border-ink-700 px-4 py-2">
        <button
          class="btn btn-xs"
          :disabled="busy !== '' || status?.state === 'running'"
          @click="runAction('start')"
        >
          <Play :size="11" />启动
        </button>
        <button
          class="btn btn-xs"
          :disabled="busy !== '' || status?.state !== 'running'"
          @click="runAction('stop')"
        >
          <Square :size="11" />停止
        </button>
        <button class="btn btn-xs" :disabled="busy !== ''" @click="runAction('restart')">
          <RotateCw :size="11" :class="busy === 'restart' ? 'animate-spin' : ''" />重启
        </button>
        <button class="btn btn-xs" :disabled="busy !== ''" @click="verify">
          <ShieldAlert :size="11" />校验配置
        </button>
        <span v-if="busy" class="inline-flex items-center gap-1 text-2xs text-ink-400">
          <Loader :size="11" class="animate-spin" />处理中…
        </span>
      </div>
    </section>

    <!-- Bundled binary self-check + on-demand download -->
    <section v-if="bundled" class="panel">
      <div class="panel-head">
        <h2 class="panel-title">
          <Download :size="15" class="text-accent" />
          内置 frpc 自检
        </h2>
        <span class="badge" :class="bundledReady ? 'badge-ok' : 'badge-bad'">
          {{ bundledReady ? '当前平台已就绪' : '当前平台缺内置版本' }}
        </span>
      </div>

      <div class="space-y-3 px-4 py-3">
        <div
          class="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md border px-3 py-2 text-2xs"
          :class="bundledReady ? 'border-ok/40 bg-ok/10 text-ok' : 'border-warn/40 bg-warn/10 text-warn'"
        >
          <span class="inline-flex items-center gap-1.5">
            <component :is="bundledReady ? CircleCheck : TriangleAlert" :size="12" />
            当前系统 <span class="mono">{{ bundled.current.platform }}/{{ bundled.current.arch }}</span>
            → <span class="mono">{{ bundled.current.target }}</span>
          </span>
          <span v-if="currentTarget?.version" class="mono">frpc {{ currentTarget.version }}</span>
          <span v-else-if="bundledReady">已安装</span>
          <span v-else>未安装，无法启动内置 FRPC</span>
          <span class="text-ink-500">内置跟踪版本 v{{ bundled.version }}</span>
        </div>

        <p v-if="!bundledReady" class="text-2xs leading-relaxed text-ink-300">
          点击右侧「下载当前平台」即可把 frpc 直接装进程序内置目录（
          <span class="mono text-ink-200">server/vendor/frpc/{{ bundled.current.target }}/</span>
          ），无需本机安装、无需手动解压。
        </p>

        <div v-if="downloadError" class="space-y-1 rounded-md border border-bad/40 bg-bad/10 px-2.5 py-2">
          <p class="text-2xs font-medium text-bad">下载 / 安装失败</p>
          <p class="break-words text-2xs text-ink-200">{{ downloadError }}</p>
          <p class="text-2xs leading-relaxed text-ink-400">
            若提示被杀毒软件拦截，请把下面两个目录加入白名单后重试：
          </p>
          <div class="flex flex-wrap items-center gap-1.5">
            <code class="mono min-w-0 flex-1 truncate rounded border border-ink-600 bg-ink-950 px-2 py-1 text-2xs text-ink-200" :title="bundled.downloadDir">
              {{ bundled.downloadDir }}
            </code>
            <button class="btn btn-xs shrink-0" @click="copyText(bundled.downloadDir, '下载目录')">
              <Copy :size="10" />复制
            </button>
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            <code class="mono min-w-0 flex-1 truncate rounded border border-ink-600 bg-ink-950 px-2 py-1 text-2xs text-ink-200" :title="bundled.vendorRoot">
              {{ bundled.vendorRoot }}
            </code>
            <button class="btn btn-xs shrink-0" @click="copyText(bundled.vendorRoot, '内置目录')">
              <Copy :size="10" />复制
            </button>
          </div>
        </div>

        <div class="overflow-x-auto">
          <table class="table-dense">
            <thead>
              <tr>
                <th>平台</th>
                <th>目标目录</th>
                <th>状态</th>
                <th>版本</th>
                <th>大小</th>
                <th class="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="target in bundled.targets" :key="target.target">
                <td class="whitespace-nowrap">
                  <span class="mono text-2xs">{{ target.platform }}/{{ target.arch }}</span>
                  <span v-if="target.isCurrent" class="badge badge-accent ml-1.5">本机</span>
                </td>
                <td class="mono text-2xs text-ink-300">{{ target.target }}</td>
                <td>
                  <span class="badge" :class="target.installed ? 'badge-ok' : 'badge-idle'">
                    {{ target.installed ? '已安装' : '未安装' }}
                  </span>
                </td>
                <td class="mono text-2xs">{{ target.version ?? '—' }}</td>
                <td class="mono text-2xs text-ink-400">{{ formatSize(target.sizeBytes) }}</td>
                <td class="text-right">
                  <div class="flex justify-end gap-1">
                    <button
                      class="btn btn-xs"
                      :disabled="installing"
                      @click="downloadTarget(target)"
                    >
                      <component
                        :is="downloade === target.target ? Loader : Download"
                        :size="10"
                        :class="downloade === target.target ? 'animate-spin' : ''"
                      />
                      {{ downloade === target.target ? '下载中…' : target.installed ? '重装' : '下载' }}
                    </button>
                    <button
                      v-if="target.installed"
                      class="btn btn-xs"
                      :disabled="installing"
                      @click="removeTarget(target)"
                    >
                      <Trash2 :size="10" />
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <p class="text-2xs leading-relaxed text-ink-500">
          下载直接写入程序内置目录，无需重启；开关已开启时会自动接上并启动。
          内置版本跟踪 frp 官方发布 <span class="mono">v{{ bundled.version }}</span>。
        </p>
      </div>
    </section>

    <!-- Problems / warnings / external frpc -->
    <section
      v-if="status && (status.problems.length || status.warnings.length || status.external.detected || verifyOutput)"
      class="panel"
    >
      <div class="panel-head">
        <h2 class="panel-title"><TriangleAlert :size="15" class="text-warn" />诊断</h2>
      </div>
      <div class="space-y-2 px-4 py-3">
        <p
          v-for="problem in status.problems"
          :key="problem"
          class="flex gap-2 rounded-md border border-bad/40 bg-bad/10 px-2.5 py-1.5 text-2xs text-bad"
        >
          <TriangleAlert :size="12" class="mt-0.5 shrink-0" />{{ problem }}
        </p>
        <p
          v-for="warning in status.warnings"
          :key="warning"
          class="flex gap-2 rounded-md border border-warn/40 bg-warn/10 px-2.5 py-1.5 text-2xs text-warn"
        >
          <TriangleAlert :size="12" class="mt-0.5 shrink-0" />{{ warning }}
        </p>
        <div
          v-if="status.external.detected"
          class="rounded-md border border-warn/40 bg-warn/10 px-2.5 py-2 text-2xs text-warn"
        >
          <p class="flex items-start gap-2">
            <TriangleAlert :size="12" class="mt-0.5 shrink-0" />
            <span>{{ status.external.note }}</span>
          </p>
          <ul class="mt-1 space-y-0.5 pl-6">
            <li v-for="proc in status.external.processes" :key="proc.pid" class="mono text-2xs text-ink-300">
              {{ proc.name }} · pid {{ proc.pid }}
            </li>
          </ul>
        </div>
        <pre
          v-if="verifyOutput"
          class="mono max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-ink-700 bg-ink-950 px-2.5 py-2 text-2xs text-ink-300"
          >{{ verifyOutput }}</pre
        >
      </div>
    </section>

    <div class="grid min-w-0 gap-3 xl:grid-cols-2">
      <!-- Connection settings -->
      <!-- Connection settings (tabbed: basic / auth / transport / tls / log) -->
      <section class="panel">
        <div class="panel-head">
          <h2 class="panel-title"><Wifi :size="15" class="text-ok" />连接设置</h2>
          <button class="btn btn-xs btn-primary" :disabled="busy !== ''" @click="saveSettings">
            <Save :size="11" />保存并应用
          </button>
        </div>

        <div class="flex flex-wrap gap-0.5 border-b border-ink-700 px-2">
          <button
            v-for="tab in [
              { id: 'basic', label: '基础' },
              { id: 'auth', label: '认证' },
              { id: 'transport', label: '传输 / 代理' },
              { id: 'tls', label: 'TLS' },
              { id: 'log', label: '日志' },
            ]"
            :key="tab.id"
            class="tab"
            :class="settings.section === tab.id ? 'tab-active' : ''"
            @click="settings.section = tab.id as typeof settings.section"
          >
            {{ tab.label }}
          </button>
        </div>

        <div class="space-y-3 px-4 py-3">
          <!-- basic -->
          <template v-if="settings.section === 'basic'">
            <div>
              <label class="label" for="frpc-binary">frpc 可执行文件路径（留空使用内置版本）</label>
              <input
                id="frpc-binary"
                v-model="form.binaryPath"
                class="input mono"
                :placeholder="status?.binaryPath ? `内置：${status.binaryPath}` : '留空则使用内置 frpc'"
                @input="markDirty"
              />
              <p class="mt-1 text-2xs text-ink-500">
                项目自带 <span class="mono">win32 / linux / darwin</span> 各架构的 frpc，运行时按当前系统自动选择；仅在需要覆盖时才填这里。
              </p>
            </div>
            <div class="grid gap-2 sm:grid-cols-[minmax(0,1fr)_8rem]">
              <div>
                <label class="label" for="frpc-addr">FRP 服务器地址（留空使用 FRPC_SERVER_ADDR）</label>
                <input id="frpc-addr" v-model="form.serverAddr" class="input mono" placeholder="your.vps.ip" @input="markDirty" />
              </div>
              <div>
                <label class="label" for="frpc-port">服务器端口</label>
                <input
                  id="frpc-port"
                  v-model.number="form.serverPort"
                  class="input mono"
                  type="number"
                  min="0"
                  max="65535"
                  @input="markDirty"
                />
              </div>
            </div>
            <div class="grid gap-2 sm:grid-cols-2">
              <div>
                <label class="label" for="frpc-user">user（frps 侧代理名前缀）</label>
                <input id="frpc-user" v-model="form.user" class="input mono" placeholder="可选" @input="markDirty" />
              </div>
              <div>
                <label class="label" for="frpc-udp">udpPacketSize</label>
                <input
                  id="frpc-udp"
                  v-model.number="form.udpPacketSize"
                  class="input mono"
                  type="number"
                  min="0"
                  max="65535"
                  placeholder="0 = 默认"
                  @input="markDirty"
                />
              </div>
            </div>
            <div>
              <label class="label" for="frpc-dns">dnsServer（解析 serverAddr 用）</label>
              <input id="frpc-dns" v-model="form.dnsServer" class="input mono" placeholder="可选，如 8.8.8.8" @input="markDirty" />
            </div>
            <div class="space-y-2 rounded-md border border-ink-700 bg-ink-900 px-2.5 py-2">
              <label class="flex cursor-pointer items-start gap-2">
                <input v-model="form.autoRestart" type="checkbox" class="mt-0.5 accent-ok" @change="markDirty" />
                <span class="text-2xs leading-relaxed text-ink-300">
                  异常退出后自动重启
                  <span class="block text-ink-500">指数退避，最长 30s 间隔；运行满 60s 后重置计数。</span>
                </span>
              </label>
              <label class="flex cursor-pointer items-start gap-2">
                <input v-model="form.strictConfig" type="checkbox" class="mt-0.5 accent-warn" @change="markDirty" />
                <span class="text-2xs leading-relaxed text-ink-300">
                  严格配置校验
                  <span class="block text-ink-500">
                    开启后 <span class="mono">frpc verify</span> 会对未知字段报错；含工具专属段（如 frpmgr 的
                    <span class="mono">[frpmgr]</span>）时请保持关闭。
                  </span>
                </span>
              </label>
            </div>
          </template>

          <!-- auth -->
          <template v-else-if="settings.section === 'auth'">
            <div>
              <label class="label">鉴权方式 (auth.method)</label>
              <div class="flex gap-2">
                <button
                  v-for="m in [
                    { id: 'token', label: 'Token（推荐）' },
                    { id: 'oidc', label: 'OIDC' },
                  ]"
                  :key="m.id"
                  class="flex-1 rounded-lg border px-3 py-2 text-left transition-colors"
                  :class="
                    form.auth.method === m.id
                      ? 'border-accent/60 bg-accent-dim/50 text-accent'
                      : 'border-ink-700 bg-ink-900 text-ink-300 hover:border-ink-600'
                  "
                  @click="form.auth.method = m.id as 'token' | 'oidc'; markDirty()"
                >
                  <span class="text-xs font-semibold">{{ m.label }}</span>
                </button>
              </div>
            </div>

            <template v-if="form.auth.method === 'token'">
              <div>
                <label class="label" for="frpc-token-env">Token 所在 .env 变量名</label>
                <input
                  id="frpc-token-env"
                  v-model="form.auth.tokenEnv"
                  class="input mono"
                  placeholder="FRPC_TOKEN"
                  @input="markDirty"
                />
                <p class="mt-1 flex items-center gap-1.5 text-2xs">
                  <component
                    :is="tokenConfigured ? CircleCheck : TriangleAlert"
                    :size="11"
                    :class="tokenConfigured ? 'text-ok' : 'text-warn'"
                  />
                  <span :class="tokenConfigured ? 'text-ok' : 'text-warn'">
                    {{ tokenConfigured ? `${form.auth.tokenEnv || 'FRPC_TOKEN'} 已在 .env 中配置` : `未在 .env 中找到 ${form.auth.tokenEnv || 'FRPC_TOKEN'}` }}
                  </span>
                </p>
                <p class="mt-1 text-2xs text-ink-500">
                  这里只填变量名，值永远留在 <span class="mono">.env</span>，不会写入配置也不会回传浏览器。
                </p>
              </div>
            </template>

            <template v-else>
              <div class="grid gap-2 sm:grid-cols-2">
                <div>
                  <label class="label" for="frpc-oidc-id">oidc.clientID</label>
                  <input id="frpc-oidc-id" v-model="form.auth.oidc.clientID" class="input mono" @input="markDirty" />
                </div>
                <div>
                  <label class="label" for="frpc-oidc-secret">客户端密钥所在 .env 变量名</label>
                  <input
                    id="frpc-oidc-secret"
                    v-model="form.auth.oidc.clientSecretEnv"
                    class="input mono"
                    placeholder="FRPC_OIDC_CLIENT_SECRET"
                    @input="markDirty"
                  />
                </div>
              </div>
              <div>
                <label class="label" for="frpc-oidc-endpoint">oidc.tokenEndpointURL</label>
                <input
                  id="frpc-oidc-endpoint"
                  v-model="form.auth.oidc.tokenEndpointURL"
                  class="input mono"
                  placeholder="https://idp.example.com/token"
                  @input="markDirty"
                />
              </div>
              <div>
                <label class="label" for="frpc-oidc-aud">oidc.audience（可选）</label>
                <input id="frpc-oidc-aud" v-model="form.auth.oidc.audience" class="input mono" @input="markDirty" />
              </div>
              <p class="flex items-center gap-1.5 text-2xs">
                <component
                  :is="oidcSecretConfigured ? CircleCheck : TriangleAlert"
                  :size="11"
                  :class="oidcSecretConfigured ? 'text-ok' : 'text-warn'"
                />
                <span :class="oidcSecretConfigured ? 'text-ok' : 'text-warn'">
                  {{ oidcSecretConfigured ? '客户端密钥已在 .env 中配置' : '未在 .env 中找到客户端密钥（公共客户端可忽略）' }}
                </span>
              </p>
            </template>

            <div>
              <label class="label">additionalScopes</label>
              <div class="flex flex-wrap gap-3">
                <label class="flex cursor-pointer items-center gap-1.5 text-2xs text-ink-300">
                  <input
                    type="checkbox"
                    class="accent-accent"
                    :checked="form.auth.additionalScopes.includes('HeartBeats')"
                    @change="toggleScope('HeartBeats', ($event.target as HTMLInputElement).checked)"
                  />
                  HeartBeats
                </label>
                <label class="flex cursor-pointer items-center gap-1.5 text-2xs text-ink-300">
                  <input
                    type="checkbox"
                    class="accent-accent"
                    :checked="form.auth.additionalScopes.includes('NewWorkConns')"
                    @change="toggleScope('NewWorkConns', ($event.target as HTMLInputElement).checked)"
                  />
                  NewWorkConns
                </label>
              </div>
            </div>
          </template>

          <!-- transport -->
          <template v-else-if="settings.section === 'transport'">
            <div>
              <label class="label" for="frpc-protocol">传输协议 (transport.protocol)</label>
              <select id="frpc-protocol" v-model="form.transport.protocol" class="input" @change="markDirty">
                <option value="tcp">tcp</option>
                <option value="quic">quic</option>
                <option value="kcp">kcp</option>
                <option value="websocket">websocket</option>
              </select>
            </div>

            <div class="rounded-md border border-ink-700 bg-ink-900 px-2.5 py-2">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <label class="label mb-0" for="frpc-proxy-url">上游代理 (transport.proxyURL)</label>
                <div class="flex gap-1">
                  <button class="btn btn-xs" @click="useV2raynProxy">
                    <Zap :size="10" />v2rayN 默认
                  </button>
                  <button v-if="form.transport.proxyURL" class="btn btn-xs" @click="clearProxyUrl">
                    <X :size="10" />清除
                  </button>
                </div>
              </div>
              <input
                id="frpc-proxy-url"
                v-model="form.transport.proxyURL"
                class="input mono mt-1"
                placeholder="socks5://127.0.0.1:10808"
                @input="markDirty"
              />
              <p class="mt-1 text-2xs leading-relaxed text-ink-500">
                支持 <span class="mono">socks5://</span>、<span class="mono">socks5h://</span>、
                <span class="mono">http://</span>、<span class="mono">https://</span>，可带
                <span class="mono">user:pass@</span>。v2rayN / v2rayA 默认 SOCKS 入站为
                <span class="mono text-ink-300">127.0.0.1:10808</span>，HTTP 入站通常为
                <span class="mono text-ink-300">10809</span>。留空则直连 FRP 服务器。
              </p>
            </div>

            <div class="grid gap-2 sm:grid-cols-2">
              <div>
                <label class="label" for="frpc-hb-int">heartbeatInterval（秒，0=默认）</label>
                <input id="frpc-hb-int" v-model.number="form.transport.heartbeatInterval" class="input mono" type="number" min="0" max="3600" @input="markDirty" />
              </div>
              <div>
                <label class="label" for="frpc-hb-to">heartbeatTimeout（秒，0=默认）</label>
                <input id="frpc-hb-to" v-model.number="form.transport.heartbeatTimeout" class="input mono" type="number" min="0" max="3600" @input="markDirty" />
              </div>
              <div>
                <label class="label" for="frpc-pool">poolCount（0=默认）</label>
                <input id="frpc-pool" v-model.number="form.transport.poolCount" class="input mono" type="number" min="0" max="100" @input="markDirty" />
              </div>
              <div>
                <label class="label" for="frpc-dial">dialServerTimeout（秒，0=默认）</label>
                <input id="frpc-dial" v-model.number="form.transport.dialServerTimeout" class="input mono" type="number" min="0" max="600" @input="markDirty" />
              </div>
            </div>
            <label class="flex cursor-pointer items-start gap-2 rounded-md border border-ink-700 bg-ink-900 px-2.5 py-2">
              <input v-model="form.transport.tcpMux" type="checkbox" class="mt-0.5 accent-ok" @change="markDirty" />
              <span class="text-2xs leading-relaxed text-ink-300">
                tcpMux 多路复用
                <span class="block text-ink-500">默认开启；走 websocket / 代理时若连接不稳可尝试关闭。</span>
              </span>
            </label>
          </template>

          <!-- tls -->
          <template v-else-if="settings.section === 'tls'">
            <label class="flex cursor-pointer items-start gap-2 rounded-md border border-ink-700 bg-ink-900 px-2.5 py-2">
              <input v-model="form.tls.enable" type="checkbox" class="mt-0.5 accent-ok" @change="markDirty" />
              <span class="text-2xs leading-relaxed text-ink-300">
                transport.tls.enable
                <span class="block text-ink-500">与 frps 协商 TLS；服务器未开启 TLS 时必须关闭。</span>
              </span>
            </label>
            <div>
              <label class="label" for="frpc-tls-sni">serverName（SNI，可留空）</label>
              <input id="frpc-tls-sni" v-model="form.tls.serverName" class="input mono" placeholder="默认取 serverAddr" @input="markDirty" />
            </div>
            <div class="grid gap-2 sm:grid-cols-2">
              <div>
                <label class="label" for="frpc-tls-cert">certFile（mTLS）</label>
                <input id="frpc-tls-cert" v-model="form.tls.certFile" class="input mono" placeholder="相对 DATA_DIR 或绝对路径" @input="markDirty" />
              </div>
              <div>
                <label class="label" for="frpc-tls-key">keyFile（mTLS）</label>
                <input id="frpc-tls-key" v-model="form.tls.keyFile" class="input mono" placeholder="需与 certFile 同时配置" @input="markDirty" />
              </div>
            </div>
            <div>
              <label class="label" for="frpc-tls-ca">trustedCaFile（可选）</label>
              <input id="frpc-tls-ca" v-model="form.tls.trustedCaFile" class="input mono" @input="markDirty" />
            </div>
            <label class="flex cursor-pointer items-start gap-2 rounded-md border border-ink-700 bg-ink-900 px-2.5 py-2">
              <input v-model="form.tls.disableCustomTLSFirstByte" type="checkbox" class="mt-0.5 accent-warn" @change="markDirty" />
              <span class="text-2xs leading-relaxed text-ink-300">
                disableCustomTLSFirstByte
                <span class="block text-ink-500">让 TLS 流量看起来像普通 TLS 握手（绕过部分中间设备探测）。</span>
              </span>
            </label>
            <p class="flex min-w-0 items-start gap-1.5 break-words text-2xs leading-relaxed text-ink-500">
              <ShieldAlert :size="11" class="mt-0.5 shrink-0 text-ok" />
              证书只填路径；保存时会校验文件是否存在。私钥内容不会写入 <span class="mono">hub.config.json</span>。
            </p>
          </template>

          <!-- log -->
          <template v-else>
            <div>
              <label class="label" for="frpc-log-to">log.to</label>
              <input
                id="frpc-log-to"
                v-model="form.log.to"
                class="input mono"
                placeholder="console"
                @input="markDirty"
              />
              <p class="mt-1 text-2xs text-ink-500">
                <span class="mono">console</span> 让 Hub 抓取日志并显示在下方日志面板；填文件路径则写入文件（此时控制台日志面板会变空）。
              </p>
            </div>
            <div class="grid gap-2 sm:grid-cols-2">
              <div>
                <label class="label" for="frpc-log-level">log.level</label>
                <select id="frpc-log-level" v-model="form.log.level" class="input" @change="markDirty">
                  <option v-for="lv in ['trace', 'debug', 'info', 'warn', 'error']" :key="lv" :value="lv">{{ lv }}</option>
                </select>
              </div>
              <div>
                <label class="label" for="frpc-log-days">log.maxDays</label>
                <input id="frpc-log-days" v-model.number="form.log.maxDays" class="input mono" type="number" min="0" max="365" @input="markDirty" />
              </div>
            </div>
            <label class="flex cursor-pointer items-start gap-2 rounded-md border border-ink-700 bg-ink-900 px-2.5 py-2">
              <input v-model="form.log.disablePrintColor" type="checkbox" class="mt-0.5 accent-warn" @change="markDirty" />
              <span class="text-2xs leading-relaxed text-ink-300">
                log.disablePrintColor
                <span class="block text-ink-500">关闭 ANSI 颜色（写入文件或需要纯文本日志时用）。</span>
              </span>
            </label>
          </template>
        </div>
      </section>

      <!-- Proxies -->
      <section class="panel">
        <div class="panel-head">
          <h2 class="panel-title"><Network :size="15" class="text-violet" />代理映射 ([[proxies]])</h2>
          <div class="flex items-center gap-2">
            <span class="badge" :class="dirty ? 'badge-warn' : 'badge-idle'">
              {{ dirty ? '未保存' : '已同步' }}
            </span>
            <button class="btn btn-xs" @click="addProxy"><Plus :size="11" />新增</button>
            <button class="btn btn-xs btn-primary" :disabled="busy !== '' || !dirty" @click="saveProxies">
              <Save :size="11" />保存
            </button>
          </div>
        </div>
        <div class="space-y-2 px-4 py-3">
          <p class="text-2xs text-ink-500">
            本地端口留空即绑定 Gateway 端口
            <span class="mono text-ink-300">{{ gatewayPort }}</span
            >；指向 Admin 端口会被后端直接拒绝（双端口隔离红线）。
          </p>

          <div
            v-for="(proxy, index) in proxies"
            :key="index"
            class="space-y-2 rounded-md border border-ink-700 bg-ink-900 px-2.5 py-2"
          >
            <div class="flex items-center gap-2">
              <input v-model="proxy.name" class="input mono" placeholder="proxy-name" @input="markDirty" />
              <select v-model="proxy.type" class="input w-24 shrink-0" @change="markDirty">
                <option v-for="t in ['tcp', 'udp', 'http', 'https', 'stcp', 'sudp']" :key="t" :value="t">
                  {{ t }}
                </option>
              </select>
              <button
                class="shrink-0 rounded p-1 text-ink-500 hover:bg-ink-800 hover:text-bad"
                title="删除该代理"
                @click="removeProxy(index)"
              >
                <X :size="12" />
              </button>
            </div>
            <div class="grid gap-2 sm:grid-cols-3">
              <div>
                <label class="label">本地端口</label>
                <input
                  v-model.number="proxy.localPort"
                  class="input mono"
                  type="number"
                  :placeholder="String(gatewayPort)"
                  min="1"
                  max="65535"
                  @input="markDirty"
                />
              </div>
              <div>
                <label class="label">远程端口</label>
                <input
                  v-model.number="proxy.remotePort"
                  class="input mono"
                  type="number"
                  min="1"
                  max="65535"
                  placeholder="vps 端口"
                  @input="markDirty"
                />
              </div>
              <div>
                <label class="label">subdomain</label>
                <input v-model="proxy.subdomain" class="input mono" placeholder="可选" @input="markDirty" />
              </div>
            </div>
            <div v-if="proxy.type === 'http' || proxy.type === 'https'" class="grid gap-2 sm:grid-cols-2">
              <div>
                <label class="label">customDomains（逗号分隔）</label>
                <input
                  :value="proxy.customDomains.join(',')"
                  class="input mono"
                  placeholder="mcp.example.com"
                  @input="
                    (event) => {
                      proxy.customDomains = (event.target as HTMLInputElement).value
                        .split(',')
                        .map((item) => item.trim())
                        .filter(Boolean);
                      markDirty();
                    }
                  "
                />
              </div>
              <div>
                <label class="label">secretKey</label>
                <input v-model="proxy.secretKey" class="input mono" placeholder="stcp/sudp 需要" @input="markDirty" />
              </div>
            </div>
            <div v-else-if="proxy.type === 'stcp' || proxy.type === 'sudp'">
              <label class="label">secretKey</label>
              <input v-model="proxy.secretKey" class="input mono" placeholder="访问端需一致" @input="markDirty" />
            </div>

                        <!-- http / https advanced routing -->
                        <div v-if="proxy.type === 'http' || proxy.type === 'https'" class="grid gap-2 sm:grid-cols-2">
                          <div>
                            <label class="label">locations（逗号分隔）</label>
                            <input
                              :value="proxy.locations.join(',')"
                              class="input mono"
                              placeholder="/, /mcp"
                              @input="
                                (event) => {
                                  proxy.locations = (event.target as HTMLInputElement).value
                                    .split(',')
                                    .map((item) => item.trim())
                                    .filter(Boolean);
                                  markDirty();
                                }
                              "
                            />
                          </div>
                          <div>
                            <label class="label">hostHeaderRewrite</label>
                            <input v-model="proxy.hostHeaderRewrite" class="input mono" placeholder="127.0.0.1" @input="markDirty" />
                          </div>
                          <div>
                            <label class="label">httpUser（Basic Auth 用户）</label>
                            <input v-model="proxy.httpUser" class="input mono" placeholder="可选" @input="markDirty" />
                          </div>
                          <div>
                            <label class="label">httpPassword 所在 .env 变量名</label>
                            <input
                              v-model="proxy.httpPasswordEnv"
                              class="input mono"
                              placeholder="如 FRPC_HTTP_PASSWORD"
                              @input="markDirty"
                            />
                          </div>
                          <div>
                            <label class="label">requestHeaders（每行 Key: Value）</label>
                            <textarea
                              :value="headersToText(proxy.requestHeaders)"
                              class="input mono min-h-[3.5rem]"
                              placeholder="X-From: hub"
                              @input="
                                (event) => {
                                  proxy.requestHeaders = textToHeaders((event.target as HTMLTextAreaElement).value);
                                  markDirty();
                                }
                              "
                            />
                          </div>
                          <div>
                            <label class="label">responseHeaders（每行 Key: Value）</label>
                            <textarea
                              :value="headersToText(proxy.responseHeaders)"
                              class="input mono min-h-[3.5rem]"
                              placeholder="X-Back: hub"
                              @input="
                                (event) => {
                                  proxy.responseHeaders = textToHeaders((event.target as HTMLTextAreaElement).value);
                                  markDirty();
                                }
                              "
                            />
                          </div>
                        </div>

                        <!-- per-proxy transport -->
                        <div class="grid gap-2 sm:grid-cols-2">
                          <div>
                            <label class="label">bandwidthLimit</label>
                            <input v-model="proxy.bandwidthLimit" class="input mono" placeholder="如 1MB，留空不限速" @input="markDirty" />
                          </div>
                          <div>
                            <label class="label">bandwidthLimitMode</label>
                            <select v-model="proxy.bandwidthLimitMode" class="input" @change="markDirty">
                              <option :value="null">默认</option>
                              <option value="client">client</option>
                              <option value="server">server</option>
                            </select>
                          </div>
                        </div>
                        <div class="flex flex-wrap items-center gap-3">
                          <label class="flex cursor-pointer items-center gap-1.5 text-2xs text-ink-300">
                            <input v-model="proxy.useEncryption" type="checkbox" class="accent-ok" @change="markDirty" />
                            useEncryption
                          </label>
                          <label class="flex cursor-pointer items-center gap-1.5 text-2xs text-ink-300">
                            <input v-model="proxy.useCompression" type="checkbox" class="accent-ok" @change="markDirty" />
                            useCompression
                          </label>
                          <div class="flex items-center gap-1.5">
                            <span class="text-2xs text-ink-400">proxyProtocolVersion</span>
                            <select v-model="proxy.proxyProtocolVersion" class="input w-24" @change="markDirty">
                              <option value="">禁用</option>
                              <option value="v1">v1</option>
                              <option value="v2">v2</option>
                            </select>
                          </div>
                        </div>
          </div>

          <p
            v-if="proxies.length === 0"
            class="rounded-md border border-dashed border-ink-700 px-3 py-4 text-center text-2xs text-ink-500"
          >
            暂无代理。内置 FRPC 需要至少一条映射才能建立隧道。
          </p>
        </div>
      </section>
    </div>

    <!-- Logs -->
    <section class="panel">
      <div class="panel-head">
        <h2 class="panel-title"><Terminal :size="15" class="text-ink-300" />frpc 日志</h2>
        <div class="flex items-center gap-2">
          <span class="text-2xs text-ink-500">{{ logs.length }} 行（滚动更新）</span>
          <button
            class="btn btn-xs"
            :disabled="!status?.configPath"
            @click="copyText(status?.configPath ?? '', '配置路径')"
          >
            <component :is="copied ? CircleCheck : Copy" :size="11" />路径
          </button>
          <button class="btn btn-xs" @click="clearLogs"><Trash2 :size="11" />清空</button>
        </div>
      </div>
      <pre
        v-if="logs.length"
        class="mono max-h-80 overflow-auto whitespace-pre-wrap break-words bg-ink-950 px-3 py-2 text-2xs leading-relaxed"
        ><span
          v-for="(line, index) in logs"
          :key="index"
          class="block"
          :class="
            line.stream === 'stderr'
              ? 'text-bad'
              : line.stream === 'hub'
                ? 'text-accent'
                : 'text-ink-300'
          "
          ><span class="text-ink-600">{{ logTime(line.ts) }}</span>
          <span class="mx-1 text-ink-600">|</span>{{ line.text }}</span
        ></pre
      >
      <p v-else class="px-4 py-6 text-center text-2xs text-ink-500">
        暂无日志。启动内置 FRPC 后可在此查看登录与代理注册结果。
      </p>
      <div class="flex flex-wrap items-center gap-2 border-t border-ink-700 px-4 py-2 text-2xs text-ink-500">
        <span class="mono min-w-0 flex-1 truncate" :title="status?.configPath">
          生成配置：{{ status?.configPath || '—' }}
        </span>
        <span v-if="snapshot?.env" class="mono shrink-0">
          Gateway {{ snapshot.env.gatewayPort }} · Admin {{ snapshot.env.adminPort }}
        </span>
      </div>
    </section>
  </div>
</template>
