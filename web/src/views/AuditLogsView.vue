<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Search,
  TriangleAlert,
} from 'lucide-vue-next';

import { api, describeError, type AuditLogEntry } from '@/api/client';
import StatusIcon from '@/components/StatusIcon.vue';
import { pushToast } from '@/composables/useHub';

const MAX_ENTRIES = 500;
const PAUSE_BUFFER_LIMIT = 2_000;

const entries = shallowRef<AuditLogEntry[]>([]);
const paused = ref(false);
const connected = ref(false);
const loading = ref(false);
const error = ref<string | null>(null);
const query = ref('');
const onlyFailures = ref(false);
const expanded = ref<Set<string>>(new Set());
const droppedWhilePaused = ref(0);

const buffer = shallowRef<AuditLogEntry[]>([]);
let source: EventSource | null = null;

function entryKey(entry: AuditLogEntry): string {
  return entry.id !== undefined ? `id:${entry.id}` : `ts:${entry.ts}:${entry.toolName ?? ''}:${entry.event}`;
}

function pushEntries(items: AuditLogEntry[]): void {
  if (items.length === 0) return;
  const seen = new Set(entries.value.map(entryKey));
  const fresh = items.filter((item) => !seen.has(entryKey(item)));
  if (fresh.length === 0) return;
  entries.value = [...fresh.slice().reverse(), ...entries.value].slice(0, MAX_ENTRIES);
}

function handleEvent(entry: AuditLogEntry): void {
  if (paused.value) {
    buffer.value = [...buffer.value, entry].slice(-PAUSE_BUFFER_LIMIT);
    droppedWhilePaused.value = buffer.value.length;
    return;
  }
  pushEntries([entry]);
}

function connect(): void {
  if (source) return;
  const stream = new EventSource(api.logsStreamUrl());
  source = stream;

  stream.addEventListener('open', () => {
    connected.value = true;
  });
  stream.addEventListener('error', () => {
    connected.value = false;
  });
  stream.addEventListener('audit', (event) => {
    try {
      handleEvent(JSON.parse((event as MessageEvent<string>).data) as AuditLogEntry);
    } catch {
      // A malformed frame must never kill the stream.
    }
  });
  stream.addEventListener('hello', () => {
    connected.value = true;
  });
}

function disconnect(): void {
  source?.close();
  source = null;
  connected.value = false;
}

async function loadHistory(): Promise<void> {
  loading.value = true;
  try {
    const data = await api.logs({ limit: 200 });
    entries.value = data.entries;
    error.value = null;
  } catch (err) {
    error.value = describeError(err);
  } finally {
    loading.value = false;
  }
}

function togglePause(): void {
  paused.value = !paused.value;
  if (!paused.value) {
    pushEntries(buffer.value);
    buffer.value = [];
    droppedWhilePaused.value = 0;
    pushToast('ok', '已恢复实时滚动');
  } else {
    pushToast('warn', '已暂停滚动（后台继续缓冲）');
  }
}

function toggleExpand(key: string): void {
  const next = new Set(expanded.value);
  next.has(key) ? next.delete(key) : next.add(key);
  expanded.value = next;
}

const filtered = computed(() => {
  const needle = query.value.trim().toLowerCase();
  return entries.value.filter((entry) => {
    if (onlyFailures.value && entry.ok) return false;
    if (!needle) return true;
    return [entry.toolName, entry.event, entry.serverId, entry.profile, entry.resultSummary, entry.error]
      .filter((value): value is string => typeof value === 'string')
      .some((value) => value.toLowerCase().includes(needle));
  });
});

const failureCount = computed(() => entries.value.filter((entry) => !entry.ok).length);

const levelTone = (level: string): string =>
  level === 'error' ? 'text-bad' : level === 'warn' ? 'text-warn' : level === 'debug' ? 'text-ink-500' : 'text-ink-300';

function formatTime(ts: number): string {
  const date = new Date(ts);
  return `${date.toLocaleTimeString('zh-CN', { hour12: false })}.${String(date.getMilliseconds()).padStart(3, '0')}`;
}

function prettyJson(raw: string | null): string {
  if (!raw) return '—';
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

onMounted(async () => {
  await loadHistory();
  connect();
});

onBeforeUnmount(() => {
  disconnect();
});
</script>

<template>
  <div class="space-y-3">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h1 class="text-base font-semibold tracking-tight">实时审计日志</h1>
        <p class="text-2xs text-ink-400">
          通过 SSE (<span class="mono">/api/admin/logs/stream</span>) 实时推送；参数已递归脱敏
          （<span class="mono">secret|password|token|authorization|apikey</span>），最多保留 500 条。
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <span class="badge" :class="connected ? 'badge-ok' : 'badge-bad'">
          <Radio :size="10" :class="connected ? 'animate-pulse' : ''" />
          {{ connected ? 'SSE 已连接' : 'SSE 已断开' }}
        </span>
        <button class="btn" :class="paused ? 'btn-primary' : ''" @click="togglePause">
          <component :is="paused ? Play : Pause" :size="13" />
          {{ paused ? `恢复 (${droppedWhilePaused})` : '暂停' }}
        </button>
        <button class="btn" :disabled="loading" @click="loadHistory">
          <RefreshCw :size="13" :class="loading ? 'animate-spin' : ''" />
          重载历史
        </button>
      </div>
    </div>

    <p v-if="error" class="rounded-md border border-bad/40 bg-bad/10 px-3 py-2 text-xs text-bad">
      {{ error }}
    </p>

    <div class="panel overflow-hidden">
      <div class="flex flex-wrap items-center gap-2 border-b border-ink-700 px-3 py-2">
        <div class="relative min-w-[14rem] flex-1">
          <Search :size="13" class="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-ink-500" />
          <input
            v-model="query"
            class="input pl-7"
            placeholder="按工具名 / 事件 / serverId / 结果 过滤…"
          />
        </div>
        <label class="flex cursor-pointer items-center gap-1.5 text-2xs text-ink-300">
          <input v-model="onlyFailures" type="checkbox" class="accent-bad" />
          仅失败
        </label>
        <span class="ml-auto flex items-center gap-3 text-2xs text-ink-400">
          <span class="inline-flex items-center gap-1">
            <Activity :size="11" class="text-accent" />{{ filtered.length }} 条显示
          </span>
          <span class="inline-flex items-center gap-1" :class="failureCount ? 'text-bad' : ''">
            <TriangleAlert :size="11" />{{ failureCount }} 条失败
          </span>
          <span class="mono">{{ entries.length }}/{{ MAX_ENTRIES }} 缓冲</span>
        </span>
      </div>

      <div class="max-h-[calc(100vh-19rem)] overflow-auto">
        <ul v-if="filtered.length" class="divide-y divide-ink-800">
          <li v-for="entry in filtered" :key="entryKey(entry)" class="text-2xs">
            <button
              class="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-ink-800/60"
              @click="toggleExpand(entryKey(entry))"
            >
              <component
                :is="expanded.has(entryKey(entry)) ? ChevronDown : ChevronRight"
                :size="12"
                class="shrink-0 text-ink-500"
              />
              <StatusIcon :status="entry.ok ? 'pass' : 'fail'" :size="11" class="shrink-0" />
              <span class="mono shrink-0 tabular-nums text-ink-500">{{ formatTime(entry.ts) }}</span>
              <span class="shrink-0 font-medium" :class="levelTone(entry.level)">
                {{ entry.level.toUpperCase() }}
              </span>
              <span class="mono shrink-0 text-ink-400">{{ entry.event }}</span>
              <span class="truncate text-ink-100">{{ entry.toolName ?? '—' }}</span>
              <span v-if="entry.serverId" class="badge badge-idle shrink-0">{{ entry.serverId }}</span>
              <span
                v-if="entry.durationMs !== null"
                class="ml-auto shrink-0 tabular-nums text-ink-500"
              >
                {{ entry.durationMs }}ms
              </span>
              <span v-else class="ml-auto shrink-0" />
              <span class="mono shrink-0 text-ink-600">{{ entry.ip ?? '' }}</span>
            </button>

            <div
              v-if="expanded.has(entryKey(entry))"
              class="space-y-2 border-t border-ink-800 bg-ink-900/60 px-4 py-2"
            >
              <div v-if="entry.resultSummary">
                <p class="label">结果摘要</p>
                <pre class="mono whitespace-pre-wrap break-words rounded bg-ink-950 px-2 py-1.5 text-2xs text-ink-200">{{ entry.resultSummary }}</pre>
              </div>
              <div v-if="entry.error">
                <p class="label text-bad">错误</p>
                <pre class="mono whitespace-pre-wrap break-words rounded border border-bad/30 bg-bad/10 px-2 py-1.5 text-2xs text-bad">{{ entry.error }}</pre>
              </div>
              <div>
                <p class="label">脱敏参数</p>
                <pre class="mono max-h-56 overflow-auto whitespace-pre-wrap break-words rounded bg-ink-950 px-2 py-1.5 text-2xs text-ink-300">{{ prettyJson(entry.argsRedacted) }}</pre>
              </div>
              <dl class="grid grid-cols-2 gap-x-4 gap-y-0.5 text-2xs text-ink-400 sm:grid-cols-4">
                <div><dt class="inline text-ink-500">profile: </dt><dd class="mono inline">{{ entry.profile ?? '—' }}</dd></div>
                <div><dt class="inline text-ink-500">client: </dt><dd class="mono inline">{{ entry.clientId ?? '—' }}</dd></div>
                <div><dt class="inline text-ink-500">ip: </dt><dd class="mono inline">{{ entry.ip ?? '—' }}</dd></div>
                <div><dt class="inline text-ink-500">id: </dt><dd class="mono inline">{{ entry.id ?? '—' }}</dd></div>
              </dl>
            </div>
          </li>
        </ul>
        <p v-else class="px-4 py-12 text-center text-2xs text-ink-500">
          {{ entries.length === 0 ? '暂无审计记录。调用任意 MCP 工具后这里会实时滚动。' : '没有匹配的日志。' }}
        </p>
      </div>
    </div>
  </div>
</template>