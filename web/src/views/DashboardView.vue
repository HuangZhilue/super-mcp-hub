<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  Activity,
  CircleCheck,
  Copy,
  Cpu,
  Gauge,
  KeyRound,
  Play,
  RefreshCw,
  Server,
  TriangleAlert,
  Users,
  Wrench,
  Zap,
} from 'lucide-vue-next';

import {
  api,
  describeError,
  type DoctorReport,
  type OverviewResponse,
} from '@/api/client';
import StatusIcon from '@/components/StatusIcon.vue';
import { hub, pushToast } from '@/composables/useHub';

const overview = ref<OverviewResponse | null>(null);
const doctor = ref<DoctorReport | null>(null);
const loading = ref(true);
const doctorRunning = ref(false);
const error = ref<string | null>(null);
const inlineCopied = ref(false);

const publicMcpUrl = computed(() => {
  const base =
    overview.value?.ports.publicUrl ??
    hub.state.status?.ports.publicUrl ??
    '';
  return `${base.replace(/\/+$/, '')}/mcp`;
});

const suggestMeta = computed(() => overview.value?.counts.suggestMetaMode === true);

const stats = computed(() => {
  const counts = overview.value?.counts;
  return [
    {
      label: '暴露工具数',
      value: counts ? String(counts.exposedTools) : '—',
      hint: counts ? `内置/技能 ${counts.builtinTools} · 外部 ${counts.externalTools}` : '',
      icon: Wrench,
      tone: 'text-accent',
    },
    {
      label: '活跃 MCP 进程',
      value: counts ? String(counts.activeMcpProcesses) : '—',
      hint: counts ? `已连接 ${counts.connectedMcpServers}/${counts.externalServers} 个上游服务` : '',
      icon: Server,
      tone: 'text-ok',
    },
    {
      label: '今日调用',
      value: overview.value ? String(overview.value.today.toolCalls) : '—',
      hint: overview.value
        ? `成功 ${overview.value.today.toolCallsOk} · 失败 ${Math.max(
            0,
            overview.value.today.toolCalls - overview.value.today.toolCallsOk,
          )}`
        : '',
      icon: Activity,
      tone: 'text-violet',
    },
    {
      label: 'Skills / DCR 客户端',
      value: counts ? `${counts.registeredSkills} / ${counts.dcrClients}` : '—',
      hint: counts ? `当前 Profile 启用 ${counts.enabledSkills} 个 Skill` : '',
      icon: Users,
      tone: 'text-warn',
    },
  ] as const;
});

const doctorTone = computed(() => {
  const overall = doctor.value?.overall;
  return overall === 'pass' ? 'badge-ok' : overall === 'warn' ? 'badge-warn' : overall === 'fail' ? 'badge-bad' : 'badge-idle';
});

const doctorLabel = computed(() => {
  const overall = doctor.value?.overall;
  return overall === 'pass' ? '全部通过' : overall === 'warn' ? '存在警告' : overall === 'fail' ? '存在失败项' : '尚未体检';
});

async function loadOverview(): Promise<void> {
  try {
    overview.value = await api.overview();
    error.value = null;
  } catch (err) {
    error.value = describeError(err);
  }
}

async function runDoctor(): Promise<void> {
  doctorRunning.value = true;
  try {
    doctor.value = await api.doctor();
    pushToast(
      doctor.value.overall === 'pass' ? 'ok' : doctor.value.overall === 'warn' ? 'warn' : 'bad',
      `体检完成：${doctor.value.summary.pass} 通过 / ${doctor.value.summary.warn} 警告 / ${doctor.value.summary.fail} 失败`,
    );
    await loadOverview();
  } catch (err) {
    pushToast('bad', `体检失败：${describeError(err)}`);
  } finally {
    doctorRunning.value = false;
  }
}

async function copyMcpUrl(): Promise<void> {
  try {
    await navigator.clipboard.writeText(publicMcpUrl.value);
    inlineCopied.value = true;
    window.setTimeout(() => {
      inlineCopied.value = false;
    }, 1_500);
  } catch {
    pushToast('warn', '浏览器拒绝写入剪贴板，请手动复制。');
  }
}

function formatTime(ts: number | null | undefined): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
}

onMounted(async () => {
  loading.value = true;
  await Promise.all([loadOverview(), hub.refresh()]);
  loading.value = false;
});
</script>

<template>
  <div class="space-y-4">
    <!-- Header row -->
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h1 class="text-base font-semibold tracking-tight">仪表盘</h1>
        <p class="text-2xs text-ink-400">
          Node {{ overview?.node ?? hub.state.status?.node ?? '—' }} ·
          Profile
          <span class="mono text-ink-200">{{ overview?.config.activeProfile ?? '—' }}</span> ·
          协作模式
          <span class="mono text-ink-200">{{ overview?.config.effectiveCodingMode ?? '—' }}</span> ·
          暴露模式
          <span class="mono text-ink-200">{{ overview?.config.exposeMode ?? '—' }}</span>
        </p>
      </div>
      <div class="flex items-center gap-2">
        <button class="btn" :disabled="loading" @click="loadOverview">
          <RefreshCw :size="13" :class="loading ? 'animate-spin' : ''" />
          刷新
        </button>
        <button class="btn btn-primary" :disabled="doctorRunning" @click="runDoctor">
          <Gauge :size="13" :class="doctorRunning ? 'animate-pulse' : ''" />
          {{ doctorRunning ? '体检中…' : '一键体检 (Doctor)' }}
        </button>
      </div>
    </div>

    <p v-if="error" class="rounded-md border border-bad/40 bg-bad/10 px-3 py-2 text-xs text-bad">
      {{ error }}
    </p>

    <!-- Meta-mode suggestion -->
    <div
      v-if="suggestMeta"
      class="flex items-start gap-2 rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn"
    >
      <TriangleAlert :size="14" class="mt-0.5 shrink-0" />
      <p class="flex-1">
        当前暴露
        <b class="mono">{{ overview?.counts.exposedTools }}</b>
        个工具，超过 25 个。工具过多会稀释 Gemini 的选工具准确率 —— 建议精简勾选，或在顶部切换到
        <b>Meta 模式</b>（仅暴露 3 个元工具，按需动态发现）。
      </p>
      <button class="btn btn-xs shrink-0" @click="hub.setExposeMode('meta')">切到 Meta</button>
    </div>

    <!-- Stat cards -->
    <div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      <div v-for="card in stats" :key="card.label" class="panel px-4 py-3">
        <div class="flex items-center justify-between">
          <span class="text-2xs uppercase tracking-wider text-ink-400">{{ card.label }}</span>
          <component :is="card.icon" :size="15" :class="card.tone" />
        </div>
        <p class="mt-1 text-2xl font-semibold leading-tight tabular-nums">{{ card.value }}</p>
        <p class="mt-0.5 truncate text-2xs text-ink-500" :title="card.hint">{{ card.hint || '—' }}</p>
      </div>
    </div>

    <div class="grid gap-3 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
      <!-- Doctor card -->
      <section class="panel flex flex-col">
        <div class="panel-head">
          <h2 class="panel-title">
            <Gauge :size="15" class="text-accent" />
            一键体检 (Doctor)
          </h2>
          <div class="flex items-center gap-2">
            <span class="badge" :class="doctorTone">{{ doctorLabel }}</span>
            <button class="btn btn-xs" :disabled="doctorRunning" @click="runDoctor">
              <Play :size="11" />
              运行
            </button>
          </div>
        </div>

        <div v-if="!doctor" class="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-10 text-center">
          <Gauge :size="26" class="text-ink-600" />
          <p class="text-xs text-ink-400">尚未运行体检</p>
          <p class="max-w-sm text-2xs text-ink-500">
            检查 Node 版本与 SQLite 可写、双端口监听与 3333 隔离、git / rg 可用性、工作区有效性、
            公网 HTTPS 穿透与外部 MCP 探活。
          </p>
          <button class="btn btn-primary btn-xs mt-1" :disabled="doctorRunning" @click="runDoctor">
            <Play :size="11" />
            立即体检
          </button>
        </div>

        <ul v-else class="max-h-[26rem] divide-y divide-ink-800 overflow-auto">
          <li v-for="check in doctor.checks" :key="check.id" class="flex gap-2.5 px-4 py-2">
            <StatusIcon :status="check.status" :size="14" class="mt-0.5 shrink-0" />
            <div class="min-w-0 flex-1">
              <p class="text-xs font-medium text-ink-100">
                {{ check.name }}
                <span class="ml-1.5 font-mono text-2xs text-ink-500">{{ check.id }}</span>
              </p>
              <p class="mt-0.5 whitespace-pre-wrap break-words text-2xs text-ink-300">{{ check.detail }}</p>
              <p v-if="check.hint" class="mt-0.5 text-2xs text-warn">提示：{{ check.hint }}</p>
            </div>
          </li>
        </ul>

        <div
          v-if="doctor"
          class="flex items-center gap-3 border-t border-ink-700 px-4 py-2 text-2xs text-ink-400"
        >
          <span class="inline-flex items-center gap-1">
            <CircleCheck :size="11" class="text-ok" />{{ doctor.summary.pass }} 通过
          </span>
          <span class="inline-flex items-center gap-1">
            <TriangleAlert :size="11" class="text-warn" />{{ doctor.summary.warn }} 警告
          </span>
          <span class="inline-flex items-center gap-1 text-bad">
            <TriangleAlert :size="11" />{{ doctor.summary.fail }} 失败
          </span>
          <span class="ml-auto mono">{{ doctor.durationMs }}ms</span>
        </div>
      </section>

      <!-- Gemini binding card -->
      <section class="panel flex flex-col">
        <div class="panel-head">
          <h2 class="panel-title">
            <Zap :size="15" class="text-warn" />
            Gemini 绑定速查
          </h2>
          <span class="badge badge-accent">MCP 端点</span>
        </div>

        <div class="space-y-3 px-4 py-3">
          <div>
            <p class="label">Gemini 连接器地址（Streamable HTTP）</p>
            <div class="flex items-center gap-2">
              <code
                class="mono min-w-0 flex-1 truncate rounded-md border border-ink-600 bg-ink-950 px-2.5 py-1.5 text-xs text-accent"
                :title="publicMcpUrl"
              >
                {{ publicMcpUrl }}
              </code>
              <button class="btn btn-xs shrink-0" @click="copyMcpUrl">
                <component :is="inlineCopied ? CircleCheck : Copy" :size="12" :class="inlineCopied ? 'text-ok' : ''" />
                {{ inlineCopied ? '已复制' : '复制' }}
              </button>
            </div>
          </div>

          <ul class="space-y-2 text-xs leading-relaxed text-ink-300">
            <li class="flex gap-2">
              <KeyRound :size="13" class="mt-0.5 shrink-0 text-accent" />
              <span>
                支持 <b>Client ID / 密钥留空自动 DCR 注册</b>（RFC 7591 动态客户端注册），也支持手动填入
                <span class="mono">.env</span> 中的预注册静态凭据
                <span
                  class="badge ml-1"
                  :class="
                    overview?.counts.dcrClients
                      ? 'badge-ok'
                      : 'badge-idle'
                  "
                >
                  DCR 客户端 {{ overview?.counts.dcrClients ?? 0 }}
                </span>
              </span>
            </li>
            <li class="flex gap-2">
              <Cpu :size="13" class="mt-0.5 shrink-0 text-violet" />
              <span>
                授权方式 OAuth 2.1 + PKCE <span class="mono">S256</span>；刷新令牌遵循 Google Persistent
                Linking（<b>不轮换 refresh_token</b>）。
              </span>
            </li>
            <li class="flex gap-2">
              <Wrench :size="13" class="mt-0.5 shrink-0 text-ok" />
              <span>
                授权确认密码来自 <span class="mono">.env</span> 的
                <span class="mono">HUB_MASTER_PASSWORD</span>，永远不会回传给浏览器。
              </span>
            </li>
          </ul>

          <div class="rounded-md border border-warn/40 bg-warn/10 px-3 py-2">
            <p class="flex items-start gap-2 text-2xs leading-relaxed text-warn">
              <TriangleAlert :size="13" class="mt-0.5 shrink-0" />
              <span>
                <b>避坑提示：Google 按域名绑定连接器</b> —— 请勿在同一个域名下重复创建多个测试连接器，
                否则新连接会覆盖旧连接器的授权关系，表现为「刚授权完又要求重新登录」。
              </span>
            </p>
          </div>
        </div>
      </section>
    </div>

    <!-- Runtime table -->
    <div class="grid gap-3 xl:grid-cols-2">
      <section class="panel overflow-hidden">
        <div class="panel-head">
          <h2 class="panel-title">
            <Server :size="15" class="text-ok" />
            外部 MCP 运行时
          </h2>
          <span class="text-2xs text-ink-400">{{ overview?.mcpServers.length ?? 0 }} 个已注册</span>
        </div>
        <div class="max-h-72 overflow-auto">
          <table v-if="overview?.mcpServers.length" class="table-dense">
            <thead>
              <tr>
                <th>Server</th>
                <th>传输</th>
                <th>状态</th>
                <th>PID</th>
                <th>工具</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="server in overview?.mcpServers" :key="server.serverId">
                <td class="mono text-ink-100">{{ server.serverId }}</td>
                <td class="text-ink-400">{{ server.transport }}</td>
                <td>
                  <span class="badge" :class="server.connected ? 'badge-ok' : 'badge-idle'">
                    {{ server.connected ? '已连接' : '未连接' }}
                  </span>
                </td>
                <td class="mono text-ink-400">{{ server.pid ?? '—' }}</td>
                <td class="tabular-nums text-ink-300">{{ server.cachedToolCount }}</td>
              </tr>
            </tbody>
          </table>
          <p v-else class="px-4 py-8 text-center text-2xs text-ink-500">
            尚未导入任何外部 MCP。前往「资产扫描」一键导入本机 Antigravity / VS Code / Hermes 等配置。
          </p>
        </div>
      </section>

      <section class="panel overflow-hidden">
        <div class="panel-head">
          <h2 class="panel-title">
            <Activity :size="15" class="text-violet" />
            近期调用
          </h2>
          <router-link to="/logs" class="text-2xs text-accent hover:underline">查看全部 →</router-link>
        </div>
        <div class="max-h-72 overflow-auto">
          <ul v-if="overview?.recentActivity.length" class="divide-y divide-ink-800">
            <li
              v-for="entry in overview.recentActivity"
              :key="entry.id ?? `${entry.ts}-${entry.event}`"
              class="flex items-center gap-2 px-4 py-1.5 text-2xs"
            >
              <StatusIcon
                :status="entry.status === 'running' ? 'running' : entry.ok ? 'pass' : 'fail'"
                :size="11"
                class="shrink-0"
              />
              <span class="mono text-ink-500">{{ formatTime(entry.ts) }}</span>
              <span class="truncate font-medium text-ink-200">{{ entry.toolName ?? entry.event }}</span>
              <span
                class="ml-auto shrink-0 tabular-nums"
                :class="entry.status === 'running' ? 'text-sky-400' : 'text-ink-500'"
              >
                {{ entry.status === 'running' ? '执行中…' : entry.durationMs !== null ? `${entry.durationMs}ms` : '' }}
              </span>
            </li>
          </ul>
          <p v-else class="px-4 py-8 text-center text-2xs text-ink-500">暂无调用记录</p>
        </div>
      </section>
    </div>
  </div>
</template>