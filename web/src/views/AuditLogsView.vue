<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import {
  Activity,
  Braces,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  FileText,
  Loader2,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Search,
  TriangleAlert,
  Trash2,
} from 'lucide-vue-next';

import { api, describeError, type AuditLogEntry } from '@/api/client';
import ConfirmDialog from '@/components/ConfirmDialog.vue';
import StatusIcon from '@/components/StatusIcon.vue';
import { pushToast } from '@/composables/useHub';

const MAX_ENTRIES = 500;
const PAUSE_BUFFER_LIMIT = 2_000;
const FRESH_ANIMATION_MS = 1_250;
const FINISH_REFLASH_MIN_AGE_MS = 450;
const LIVE_TICK_MS = 50;
const MAX_ANIMATED_BATCH = 20;

type FreshPhase = 'enter' | 'finish';

const entries = shallowRef<AuditLogEntry[]>([]);
const freshModes = shallowRef<Map<string, FreshPhase>>(new Map());
const liveNow = ref(Date.now());
const paused = ref(false);
const connected = ref(false);
const loading = ref(false);
const error = ref<string | null>(null);
const query = ref('');
const onlyFailures = ref(false);
const expanded = ref<Set<string>>(new Set());
const droppedWhilePaused = ref(0);
const clearOpen = ref(false);
const highlightAuditText = shallowRef<
  typeof import('@/utils/audit-highlight').highlightAuditText | null
>(null);

const buffer = shallowRef<AuditLogEntry[]>([]);
let source: EventSource | null = null;
let highlighterPromise: Promise<typeof import('@/utils/audit-highlight')> | null = null;
const highlightedBlocks = new Map<string, import('@/utils/audit-highlight').AuditCodeLine[]>();
const MAX_HIGHLIGHT_CACHE = 64;
const freshTimers = new Map<string, ReturnType<typeof setTimeout>>();
const freshStartedAt = new Map<string, number>();
let liveTimer: ReturnType<typeof setInterval> | null = null;
let serverClockOffsetMs = 0;
let highestSeenId = -1;

function entryKey(entry: AuditLogEntry): string {
  return entry.id !== undefined ? `id:${entry.id}` : `ts:${entry.ts}:${entry.toolName ?? ''}:${entry.event}`;
}

function isRunning(entry: AuditLogEntry): boolean {
  return entry.status === 'running';
}

function syncClockOffset(serverNow: unknown): void {
  if (typeof serverNow === 'number' && Number.isFinite(serverNow)) {
    serverClockOffsetMs = serverNow - Date.now();
  }
}

function stopLiveClock(): void {
  if (liveTimer !== null) {
    clearInterval(liveTimer);
    liveTimer = null;
  }
}

function ensureLiveClock(active: boolean): void {
  if (!active) {
    stopLiveClock();
    return;
  }
  liveNow.value = Date.now();
  if (liveTimer !== null) return;
  liveTimer = setInterval(() => {
    liveNow.value = Date.now();
  }, LIVE_TICK_MS);
}

function clearFreshHighlights(keys?: Iterable<string>): void {
  if (!keys) {
    for (const timer of freshTimers.values()) clearTimeout(timer);
    freshTimers.clear();
    freshStartedAt.clear();
    if (freshModes.value.size > 0) freshModes.value = new Map();
    return;
  }

  let changed = false;
  const next = new Map(freshModes.value);
  for (const key of keys) {
    const timer = freshTimers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      freshTimers.delete(key);
    }
    freshStartedAt.delete(key);
    if (next.delete(key)) changed = true;
  }
  if (changed) freshModes.value = next;
}

function markFresh(keys: string[], phase: FreshPhase = 'enter'): void {
  if (keys.length === 0) return;
  const targets = keys.slice(0, MAX_ANIMATED_BATCH);
  const next = new Map(freshModes.value);
  const nowTs = Date.now();
  for (const key of targets) {
    next.set(key, phase);
    freshStartedAt.set(key, nowTs);
    const existing = freshTimers.get(key);
    if (existing !== undefined) clearTimeout(existing);
    const timer = setTimeout(() => {
      freshTimers.delete(key);
      freshStartedAt.delete(key);
      if (!freshModes.value.has(key)) return;
      const updated = new Map(freshModes.value);
      updated.delete(key);
      freshModes.value = updated;
    }, FRESH_ANIMATION_MS);
    freshTimers.set(key, timer);
  }
  freshModes.value = next;
}

function isEnteringEntry(entry: AuditLogEntry): boolean {
  return freshModes.value.get(entryKey(entry)) === 'enter';
}

function freshRowClass(entry: AuditLogEntry): string {
  const phase = freshModes.value.get(entryKey(entry));
  if (!phase) return '';
  const phaseClass = phase === 'finish' ? 'audit-row-fresh-finish' : 'audit-row-fresh-enter';
  if (isRunning(entry)) return `audit-row-fresh ${phaseClass} audit-row-fresh-running`;
  if (!entry.ok || entry.level === 'error') return `audit-row-fresh ${phaseClass} audit-row-fresh-fail`;
  if (entry.level === 'warn') return `audit-row-fresh ${phaseClass} audit-row-fresh-warn`;
  return `audit-row-fresh ${phaseClass} audit-row-fresh-ok`;
}

function pushEntries(items: AuditLogEntry[], animate = false): void {
  if (items.length === 0) return;

  // Merge duplicate keys inside the incoming batch while keeping arrival order.
  const latestByKey = new Map<string, AuditLogEntry>();
  const batchOrder: string[] = [];
  for (const item of items) {
    const key = entryKey(item);
    if (!latestByKey.has(key)) batchOrder.push(key);
    latestByKey.set(key, item);
  }

  const nextEntries = entries.value.slice();
  const existingIndex = new Map<string, number>();
  nextEntries.forEach((item, index) => {
    existingIndex.set(entryKey(item), index);
  });

  const newItems: AuditLogEntry[] = [];
  const finishHighlightKeys: string[] = [];
  const nowTs = Date.now();
  let updatedExisting = false;

  for (const key of batchOrder) {
    const incoming = latestByKey.get(key)!;
    const idx = existingIndex.get(key);
    if (idx !== undefined) {
      const previous = nextEntries[idx]!;
      // Never let a stale running snapshot overwrite an already completed entry.
      if (!isRunning(previous) && isRunning(incoming)) continue;
      nextEntries[idx] = incoming;
      updatedExisting = true;

      if (animate && isRunning(previous) && !isRunning(incoming)) {
        const startedAt = freshStartedAt.get(key);
        if (startedAt === undefined || nowTs - startedAt >= FINISH_REFLASH_MIN_AGE_MS) {
          finishHighlightKeys.push(key);
        }
      }
      continue;
    }
    newItems.push(incoming);
  }

  if (newItems.length === 0 && !updatedExisting) return;

  const orderedFresh = newItems.slice().reverse();
  const enterHighlightKeys = animate
    ? orderedFresh
        .filter((item) => item.id === undefined || item.id > highestSeenId)
        .map(entryKey)
    : [];

  for (const item of items) {
    if (item.id !== undefined && item.id > highestSeenId) {
      highestSeenId = item.id;
    }
  }

  entries.value =
    orderedFresh.length > 0 ? [...orderedFresh, ...nextEntries].slice(0, MAX_ENTRIES) : nextEntries;

  if (enterHighlightKeys.length > 0) {
    markFresh(enterHighlightKeys, 'enter');
  }
  if (finishHighlightKeys.length > 0) {
    markFresh(finishHighlightKeys, 'finish');
  }
}

function handleEvent(entry: AuditLogEntry): void {
  if (paused.value) {
    buffer.value = [...buffer.value, entry].slice(-PAUSE_BUFFER_LIMIT);
    droppedWhilePaused.value = buffer.value.length;
    return;
  }
  pushEntries([entry], true);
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
  stream.addEventListener('hello', (event) => {
    connected.value = true;
    try {
      const payload = JSON.parse((event as MessageEvent<string>).data) as { now?: number };
      syncClockOffset(payload.now);
    } catch {
      // Ignore malformed hello payloads.
    }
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
    syncClockOffset(data.now);
    clearFreshHighlights();
    entries.value = data.entries;
    highestSeenId = data.entries.reduce(
      (max, item) => (item.id !== undefined && item.id > max ? item.id : max),
      -1,
    );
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
    pushEntries(buffer.value, true);
    buffer.value = [];
    droppedWhilePaused.value = 0;
    pushToast('ok', '已恢复实时滚动');
  } else {
    pushToast('warn', '已暂停滚动（后台继续缓冲）');
  }
}

function toggleExpand(key: string): void {
  const next = new Set(expanded.value);
  if (next.has(key)) {
    next.delete(key);
  } else {
    next.add(key);
    void loadHighlighter();
  }
  expanded.value = next;
}

function loadHighlighter(): Promise<void> {
  highlighterPromise ??= import('@/utils/audit-highlight');
  return highlighterPromise.then(
    (module) => {
      highlightAuditText.value = module.highlightAuditText;
      highlightedBlocks.clear();
    },
    (err: unknown) => {
      highlighterPromise = null;
      pushToast('warn', `代码高亮加载失败：${describeError(err)}`);
    },
  );
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#x27;',
    };
    return entities[character]!;
  });
}

function codeLines(
  raw: string,
  format: 'text' | 'json',
): import('@/utils/audit-highlight').AuditCodeLine[] {
  const key = `${format}:${raw}`;
  const cached = highlightedBlocks.get(key);
  if (cached) return cached;

  const lines = highlightAuditText.value
    ? highlightAuditText.value(raw, format === 'json')
    : (() => {
        let plain = raw;
        if (format === 'json') {
          try {
            plain = JSON.stringify(JSON.parse(raw), null, 2);
          } catch {
            plain = raw;
          }
        }
        const sourceLines = plain.split(/\r?\n/);
        const numbered = format === 'text' && sourceLines.some((line) => /^\s*\d+\|/.test(line));
        return sourceLines.map((line, index) => {
          const numberMatch = format === 'text' ? line.match(/^\s*(\d+)\|(.*)$/) : null;
          return {
            number: numberMatch ? numberMatch[1]! : numbered ? '' : String(index + 1),
            html: escapeHtml(numberMatch ? (numberMatch[2] ?? '').replace(/^ /, '') : line),
          };
        });
      })();

  if (highlightedBlocks.size >= MAX_HIGHLIGHT_CACHE) {
    const oldest = highlightedBlocks.keys().next().value;
    if (oldest !== undefined) highlightedBlocks.delete(oldest);
  }
  highlightedBlocks.set(key, lines);
  return lines;
}

const filtered = computed(() => {
  const needle = query.value.trim().toLowerCase();
  return entries.value.filter((entry) => {
    if (onlyFailures.value && (isRunning(entry) || entry.ok)) return false;
    if (!needle) return true;
    return [entry.toolName, entry.event, entry.serverId, entry.profile, entry.resultSummary, entry.error]
      .filter((value): value is string => typeof value === 'string')
      .some((value) => value.toLowerCase().includes(needle));
  });
});

const runningCount = computed(() => entries.value.filter(isRunning).length);
const failureCount = computed(() => entries.value.filter((entry) => !isRunning(entry) && !entry.ok).length);

watch(
  runningCount,
  (count) => {
    ensureLiveClock(count > 0);
  },
  { immediate: true },
);

const levelTone = (level: string): string =>
  level === 'error'
    ? 'text-bad'
    : level === 'warn'
      ? 'text-warn'
      : level === 'debug'
        ? 'text-ink-400'
        : 'text-accent';

function elapsedMs(entry: AuditLogEntry): number | null {
  if (isRunning(entry)) {
    return Math.max(0, Math.round(liveNow.value + serverClockOffsetMs - entry.ts));
  }
  return entry.durationMs;
}

function durationTone(entry: AuditLogEntry): string {
  if (isRunning(entry)) return 'audit-duration-running';
  if (entry.durationMs === null) return 'audit-duration-unavailable';
  if (entry.durationMs <= 50) return 'audit-duration-good';
  if (entry.durationMs <= 150) return 'audit-duration-warning';
  return 'audit-duration-bad';
}

function durationLabel(entry: AuditLogEntry): string {
  const ms = elapsedMs(entry);
  return ms === null ? '—' : `${ms}ms`;
}

function durationTitle(entry: AuditLogEntry): string {
  const ms = elapsedMs(entry);
  if (isRunning(entry)) {
    return `执行中，已耗时 ${ms ?? 0}ms（实时计时）`;
  }
  return ms === null ? '耗时不可用' : `耗时 ${ms}ms（≤50ms 绿色，≤150ms 黄色，>150ms 红色）`;
}

function statusKind(entry: AuditLogEntry): 'pass' | 'fail' | 'running' {
  if (isRunning(entry)) return 'running';
  return entry.ok ? 'pass' : 'fail';
}

function statusText(entry: AuditLogEntry): string {
  if (isRunning(entry)) return '执行中';
  return entry.ok ? '成功' : '失败';
}

function statusToneClass(entry: AuditLogEntry): string {
  if (isRunning(entry)) return 'audit-status-running';
  return entry.ok ? 'audit-status-ok' : 'audit-status-fail';
}

function rowStateClass(entry: AuditLogEntry): string {
  if (isRunning(entry)) return 'audit-row-running';
  return entry.ok ? 'audit-row-ok' : 'audit-row-fail';
}

function formatTime(ts: number): string {
  const date = new Date(ts);
  return `${date.toLocaleTimeString('zh-CN', { hour12: false })}.${String(date.getMilliseconds()).padStart(3, '0')}`;
}

function clearDisplayedLogs(): void {
  const visibleKeys = new Set(filtered.value.map(entryKey));
  clearFreshHighlights(visibleKeys);
  entries.value = entries.value.filter((entry) => !visibleKeys.has(entryKey(entry)));
  expanded.value = new Set([...expanded.value].filter((key) => !visibleKeys.has(key)));
  clearOpen.value = false;
  pushToast('ok', `已从当前页面移除 ${visibleKeys.size} 条日志；数据库记录未改动`);
}

onMounted(async () => {
  await loadHistory();
  connect();
});

onBeforeUnmount(() => {
  stopLiveClock();
  clearFreshHighlights();
  disconnect();
});
</script>

<template>
  <div class="min-w-0 space-y-3">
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
        <button
          class="btn"
          :disabled="loading || filtered.length === 0"
          @click="clearOpen = true"
        >
          <Trash2 :size="13" />清理当前显示
        </button>
      </div>
    </div>

    <p v-if="error" class="rounded-md border border-bad/40 bg-bad/10 px-3 py-2 text-xs text-bad">
      {{ error }}
    </p>

    <div class="panel overflow-hidden">
      <div class="flex min-w-0 flex-wrap items-center gap-2 border-b border-ink-700 px-3 py-2">
        <div class="relative min-w-0 flex-1 basis-48">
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
        <span class="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-ink-400">
          <span v-if="runningCount > 0" class="inline-flex items-center gap-1 text-sky-400">
            <Loader2 :size="11" class="animate-spin" />{{ runningCount }} 条进行中
          </span>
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
          <li
            v-for="entry in filtered"
            :key="entryKey(entry)"
            class="audit-item text-2xs"
            :class="{
              'audit-item-fresh': isEnteringEntry(entry),
              'audit-item-running': isRunning(entry),
            }"
          >
            <button
              class="audit-row group w-full px-3 py-2 text-left transition-colors hover:bg-ink-800/70"
              :class="[rowStateClass(entry), freshRowClass(entry)]"
              :aria-expanded="expanded.has(entryKey(entry))"
              :aria-label="`${statusText(entry)} 事件 ${entry.id ?? '未知'} ${formatTime(entry.ts)}，Profile ${entry.profile ?? '未知'}，Client ${entry.clientId ?? '未知'}，${entry.event} ${entry.toolName ?? ''}`"
              @click="toggleExpand(entryKey(entry))"
            >
              <component
                :is="expanded.has(entryKey(entry)) ? ChevronDown : ChevronRight"
                :size="12"
                class="audit-expand text-ink-500 transition-colors group-hover:text-ink-200"
              />
              <span
                class="audit-status inline-flex"
                :class="statusToneClass(entry)"
                :title="statusText(entry)"
                :aria-label="statusText(entry)"
              >
                <StatusIcon :status="statusKind(entry)" :size="11" />
              </span>
              <span class="audit-id mono tabular-nums text-accent" :title="`事件 ID：${entry.id ?? '未知'}`">
                {{ entry.id ?? '—' }}
              </span>
              <time class="audit-time mono tabular-nums text-ink-100">
                {{ formatTime(entry.ts) }}
              </time>
              <span class="audit-profile mono truncate text-ink-300" :title="`Profile：${entry.profile ?? '—'}`">
                {{ entry.profile ?? '—' }}
              </span>
              <span class="audit-client mono truncate text-ink-300" :title="entry.clientId ?? 'Client 未知'">
                {{ entry.clientId ?? '—' }}
              </span>
              <span class="audit-level mono font-medium" :class="levelTone(entry.level)">
                {{ entry.level.toUpperCase() }}
              </span>
              <span class="audit-event mono truncate text-ink-100" :title="entry.event">{{ entry.event }}</span>
              <span class="audit-tool min-w-0 truncate font-medium text-ink-100" :title="entry.toolName ?? '—'">
                {{ entry.toolName ?? '—' }}
              </span>
              <span
                v-if="entry.serverId"
                class="audit-server badge badge-idle max-w-36 truncate"
                :title="entry.serverId"
              >
                {{ entry.serverId }}
              </span>
              <span
                class="audit-duration mono tabular-nums"
                :class="durationTone(entry)"
                :title="durationTitle(entry)"
              >
                {{ durationLabel(entry) }}
              </span>
              <span v-if="entry.ip" class="audit-ip mono text-sky-300" :title="`来源 IP：${entry.ip}`">
                {{ entry.ip }}
              </span>
            </button>

            <div
              v-if="expanded.has(entryKey(entry))"
              class="audit-details border-t border-ink-700 bg-ink-900/70 p-3 sm:p-4"
            >
              <div
                v-if="isRunning(entry) && !entry.resultSummary && !entry.error"
                class="audit-detail-card audit-pending"
              >
                <div class="flex items-center gap-2 px-3 py-2.5 text-2xs text-sky-300">
                  <Loader2 :size="13" class="shrink-0 animate-spin text-sky-400" />
                  <span>正在执行中，等待工具返回结果… 已耗时 <strong class="mono tabular-nums">{{ durationLabel(entry) }}</strong></span>
                </div>
              </div>
              <div v-if="entry.resultSummary" class="audit-detail-card audit-summary">
                <h3 class="audit-detail-title">
                  <FileText :size="13" class="text-accent" />
                  结果摘要
                </h3>
                <pre class="audit-code mono"><span
                  v-for="(line, index) in codeLines(entry.resultSummary, 'text')"
                  :key="index"
                  class="audit-code-line"
                ><span class="audit-line-number">{{ line.number }}</span><code v-html="line.html" /></span></pre>
              </div>
              <div v-if="entry.error" class="audit-detail-card audit-error">
                <h3 class="audit-detail-title text-bad">
                  <CircleAlert :size="13" />
                  错误信息
                </h3>
                <pre class="audit-code audit-error-code mono"><span
                  v-for="(line, index) in codeLines(entry.error, 'text')"
                  :key="index"
                  class="audit-code-line"
                ><span class="audit-line-number">{{ line.number }}</span><code v-html="line.html" /></span></pre>
              </div>
              <div v-if="entry.argsRedacted" class="audit-detail-card audit-arguments">
                <h3 class="audit-detail-title">
                  <Braces :size="13" class="text-violet" />
                  脱敏参数
                </h3>
                <pre class="audit-code audit-json mono"><span
                  v-for="(line, index) in codeLines(entry.argsRedacted, 'json')"
                  :key="index"
                  class="audit-code-line"
                ><span class="audit-line-number">{{ line.number }}</span><code v-html="line.html" /></span></pre>
              </div>
              <dl v-if="entry.serverId" class="audit-metadata">
                <div v-if="entry.serverId"><dt>MCP 服务</dt><dd class="mono" :title="entry.serverId">{{ entry.serverId }}</dd></div>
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
  <ConfirmDialog
    :open="clearOpen"
    title="清理当前显示的日志"
    description="只会从当前页面移除符合筛选条件的日志，不会删除数据库记录或清空实时流/暂停缓冲。之后可以通过“重载历史”再次查看。"
    confirm-label="清理当前显示"
    :danger="false"
    @close="clearOpen = false"
    @confirm="clearDisplayedLogs"
  />
</template>

<style scoped>
.audit-item {
  border-left: 2px solid transparent;
  transition: border-color 180ms ease;
}

.audit-item-running {
  border-left-color: rgb(56 189 248 / 0.72);
}

.audit-item-fresh {
  animation: audit-item-enter 340ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

.audit-row {
  position: relative;
  overflow: hidden;
  display: grid;
  grid-template-columns: 1rem 1rem minmax(2.5rem, auto) minmax(7.5rem, auto) minmax(3.5rem, max-content) minmax(6rem, 11rem) auto auto minmax(8rem, 1.5fr) auto auto auto;
  align-items: center;
  column-gap: 0.6rem;
}

.audit-row > * {
  position: relative;
  z-index: 1;
}

.audit-row-fresh {
  --audit-fresh-accent: #38bdf8;
  --audit-fresh-grad-start: rgb(56 189 248 / 0.34);
  --audit-fresh-grad-mid: rgb(47 129 247 / 0.22);
  --audit-fresh-grad-end: rgb(63 185 80 / 0.1);
  --audit-fresh-glow: rgb(56 189 248 / 0.72);
  --audit-fresh-edge: rgb(56 189 248 / 0.3);
  --audit-fresh-sweep: rgb(186 230 253 / 0.22);
}

.audit-row-fresh-running {
  --audit-fresh-accent: #38bdf8;
  --audit-fresh-grad-start: rgb(56 189 248 / 0.38);
  --audit-fresh-grad-mid: rgb(14 165 233 / 0.22);
  --audit-fresh-grad-end: rgb(47 129 247 / 0.08);
  --audit-fresh-glow: rgb(56 189 248 / 0.78);
  --audit-fresh-edge: rgb(56 189 248 / 0.34);
  --audit-fresh-sweep: rgb(186 230 253 / 0.26);
}

.audit-row-fresh-ok {
  --audit-fresh-accent: #3fb950;
  --audit-fresh-grad-start: rgb(63 185 80 / 0.32);
  --audit-fresh-grad-mid: rgb(47 129 247 / 0.2);
  --audit-fresh-grad-end: rgb(56 189 248 / 0.08);
  --audit-fresh-glow: rgb(63 185 80 / 0.72);
  --audit-fresh-edge: rgb(63 185 80 / 0.3);
  --audit-fresh-sweep: rgb(187 247 208 / 0.22);
}

.audit-row-fresh-warn {
  --audit-fresh-accent: #f5c542;
  --audit-fresh-grad-start: rgb(227 179 65 / 0.36);
  --audit-fresh-grad-mid: rgb(245 158 11 / 0.2);
  --audit-fresh-grad-end: rgb(227 179 65 / 0.06);
  --audit-fresh-glow: rgb(227 179 65 / 0.75);
  --audit-fresh-edge: rgb(227 179 65 / 0.3);
  --audit-fresh-sweep: rgb(254 240 138 / 0.22);
}

.audit-row-fresh-fail {
  --audit-fresh-accent: #ff7b72;
  --audit-fresh-grad-start: rgb(248 81 73 / 0.4);
  --audit-fresh-grad-mid: rgb(255 123 114 / 0.22);
  --audit-fresh-grad-end: rgb(248 81 73 / 0.08);
  --audit-fresh-glow: rgb(248 81 73 / 0.8);
  --audit-fresh-edge: rgb(255 123 114 / 0.32);
  --audit-fresh-sweep: rgb(254 202 202 / 0.24);
}

.audit-row-fresh::before,
.audit-row-fresh::after {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 0;
}

.audit-row-fresh::before {
  background: linear-gradient(
    90deg,
    var(--audit-fresh-grad-start) 0%,
    var(--audit-fresh-grad-mid) 38%,
    var(--audit-fresh-grad-end) 72%,
    transparent 100%
  );
  box-shadow:
    inset 3px 0 0 0 var(--audit-fresh-accent),
    inset 20px 0 28px -14px var(--audit-fresh-glow),
    inset 0 1px 0 0 var(--audit-fresh-edge);
}

.audit-row-fresh-enter::before {
  animation: audit-fresh-gradient 1200ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

.audit-row-fresh-finish::before {
  animation: audit-finish-gradient 1200ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

.audit-row-fresh::after {
  background: linear-gradient(
    105deg,
    transparent 0%,
    transparent 30%,
    var(--audit-fresh-sweep) 50%,
    transparent 70%,
    transparent 100%
  );
}

.audit-row-fresh-enter::after {
  animation: audit-fresh-sweep 920ms cubic-bezier(0.25, 0.8, 0.25, 1) both;
}

.audit-row-fresh-finish::after {
  animation: audit-finish-sweep 920ms cubic-bezier(0.25, 0.8, 0.25, 1) both;
}

.audit-row-fresh-enter .audit-status {
  animation: audit-fresh-icon-pop 900ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

.audit-row-fresh-finish .audit-status {
  animation: audit-finish-icon-pop 900ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

.audit-row-fresh-enter .audit-id {
  animation: audit-fresh-id-glow 900ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

.audit-row-fresh-finish .audit-id {
  animation: audit-finish-id-glow 900ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

@keyframes audit-item-enter {
  0% {
    opacity: 0.35;
    transform: translateY(-6px);
  }
  100% {
    opacity: 1;
    transform: translateY(0);
  }
}

@keyframes audit-fresh-gradient {
  0% {
    opacity: 0;
  }
  12% {
    opacity: 1;
  }
  42% {
    opacity: 0.88;
  }
  100% {
    opacity: 0;
  }
}

@keyframes audit-finish-gradient {
  0% {
    opacity: 0;
  }
  12% {
    opacity: 1;
  }
  42% {
    opacity: 0.88;
  }
  100% {
    opacity: 0;
  }
}

@keyframes audit-fresh-sweep {
  0% {
    opacity: 0;
    transform: translateX(-100%);
  }
  16% {
    opacity: 1;
  }
  74% {
    opacity: 0.65;
  }
  100% {
    opacity: 0;
    transform: translateX(100%);
  }
}

@keyframes audit-finish-sweep {
  0% {
    opacity: 0;
    transform: translateX(-100%);
  }
  16% {
    opacity: 1;
  }
  74% {
    opacity: 0.65;
  }
  100% {
    opacity: 0;
    transform: translateX(100%);
  }
}

@keyframes audit-fresh-icon-pop {
  0% {
    filter: brightness(1);
    transform: scale(1);
  }
  20% {
    filter: brightness(1.38);
    transform: scale(1.18);
  }
  100% {
    filter: brightness(1);
    transform: scale(1);
  }
}

@keyframes audit-finish-icon-pop {
  0% {
    filter: brightness(1);
    transform: scale(1);
  }
  20% {
    filter: brightness(1.38);
    transform: scale(1.18);
  }
  100% {
    filter: brightness(1);
    transform: scale(1);
  }
}

@keyframes audit-fresh-id-glow {
  0% {
    filter: brightness(1);
    text-shadow: none;
  }
  20% {
    filter: brightness(1.35);
    text-shadow: 0 0 10px var(--audit-fresh-glow);
  }
  100% {
    filter: brightness(1);
    text-shadow: none;
  }
}

@keyframes audit-finish-id-glow {
  0% {
    filter: brightness(1);
    text-shadow: none;
  }
  20% {
    filter: brightness(1.35);
    text-shadow: 0 0 10px var(--audit-fresh-glow);
  }
  100% {
    filter: brightness(1);
    text-shadow: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .audit-item-fresh,
  .audit-row-fresh .audit-status,
  .audit-row-fresh .audit-id {
    animation: none;
  }

  .audit-row-fresh::before {
    animation-duration: 750ms;
  }

  .audit-row-fresh::after {
    display: none;
  }
}

.audit-row-ok {
  border-left-color: transparent;
}

.audit-row-running {
  background: rgb(56 189 248 / 0.045);
}

.audit-row-fail {
  background: rgb(248 81 73 / 0.035);
}

.audit-status {
  justify-self: start;
  grid-column: 2;
}

.audit-status-ok {
  color: #3fb950;
}

.audit-status-running {
  color: #38bdf8;
}

.audit-status-fail {
  color: #ff7b72;
}

.audit-expand {
  grid-column: 1;
}

.audit-id {
  grid-column: 3;
  font-weight: 600;
}

.audit-time,
.audit-level,
.audit-event,
.audit-duration,
.audit-ip {
  white-space: nowrap;
}

.audit-time {
  grid-column: 4;
}

.audit-profile {
  grid-column: 5;
}

.audit-client {
  grid-column: 6;
  min-width: 0;
  max-width: 11rem;
}

.audit-level {
  grid-column: 7;
}

.audit-event {
  grid-column: 8;
}

.audit-tool {
  grid-column: 9;
}

.audit-server {
  grid-column: 10;
}

.audit-duration {
  grid-column: 11;
}

.audit-ip {
  grid-column: 12;
}

.audit-time,
.audit-duration,
.audit-ip {
  font-weight: 600;
}

.audit-event {
  justify-self: start;
}

.audit-duration {
  text-align: right;
}

.audit-duration-running {
  color: #38bdf8;
}

.audit-duration-good {
  color: #3fb950;
}

.audit-duration-warning {
  color: #d29922;
}

.audit-duration-bad {
  color: #ff7b72;
}

.audit-duration-unavailable {
  color: #6e7681;
}

.audit-ip {
  letter-spacing: 0.015em;
}

.audit-tool {
  font-size: 0.75rem;
}

.audit-details {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.75rem;
}

.audit-detail-card {
  min-width: 0;
  overflow: hidden;
  border: 1px solid #21262d;
  border-radius: 0.5rem;
  background: #0d1117;
}

.audit-pending,
.audit-error,
.audit-metadata {
  grid-column: 1 / -1;
}

.audit-pending {
  border-color: rgb(56 189 248 / 0.3);
  background: rgb(56 189 248 / 0.06);
}

.audit-error {
  border-color: rgb(248 81 73 / 0.3);
  background: rgb(248 81 73 / 0.055);
}

.audit-detail-title {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0.6rem 0.75rem;
  border-bottom: 1px solid #21262d;
  color: #b1bac4;
  font-size: 0.6875rem;
  font-weight: 600;
  letter-spacing: 0.025em;
}

.audit-code {
  display: block;
  max-height: 18rem;
  overflow: auto;
  margin: 0;
  padding: 0.5rem 0;
  background: #0d1117;
  font-size: 0.6875rem;
  line-height: 1.7;
}

.audit-json {
  max-height: 15rem;
}

.audit-error-code {
  color: #ff7b72;
}

.audit-code-line {
  display: grid;
  grid-template-columns: 3rem minmax(0, 1fr);
  gap: 0.75rem;
  min-height: 1.7em;
  padding-right: 0.75rem;
}

.audit-line-number {
  padding-right: 0.75rem;
  border-right: 1px solid #30363d;
  color: #6e7681;
  text-align: right;
  user-select: none;
}

.audit-code-line code {
  min-width: 0;
  color: #c9d1d9;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.audit-metadata {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
  gap: 0.5rem;
  margin: 0;
}

.audit-metadata > div {
  min-width: 0;
  padding: 0.6rem 0.75rem;
  border: 1px solid #21262d;
  border-radius: 0.5rem;
  background: #11161d;
}

.audit-metadata dt {
  margin-bottom: 0.25rem;
  color: #6e7681;
  font-size: 0.625rem;
  text-transform: uppercase;
  letter-spacing: 0.06em;
}

.audit-metadata dd {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  min-width: 0;
  margin: 0;
  overflow: hidden;
  color: #b1bac4;
  font-size: 0.6875rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 1100px) {
  .audit-row {
    grid-template-columns: 1rem 1rem minmax(2rem, auto) minmax(7rem, auto) minmax(3rem, max-content) minmax(5rem, 0.75fr) auto auto minmax(6rem, 1.25fr) 0 auto 0;
    column-gap: 0.5rem;
  }

  .audit-server,
  .audit-ip {
    display: none;
  }
}

@media (max-width: 800px) {
  .audit-row {
    grid-template-columns: 1rem 1rem minmax(3.5rem, auto) minmax(0, 1fr) auto auto;
    column-gap: 0.45rem;
    row-gap: 0.15rem;
  }

  .audit-event,
  .audit-server,
  .audit-ip {
    display: none;
  }

  .audit-expand,
  .audit-status {
    grid-row: 1 / span 2;
  }

  .audit-id {
    grid-row: 1;
  }

  .audit-time {
    grid-row: 1;
  }

  .audit-profile {
    grid-column: 3;
    grid-row: 2;
  }

  .audit-client {
    grid-column: 4;
    grid-row: 2;
    max-width: none;
  }

  .audit-level {
    grid-column: 5;
    grid-row: 1;
  }

  .audit-tool {
    grid-column: 5 / 7;
    grid-row: 2;
    justify-self: end;
    max-width: 100%;
  }

  .audit-duration {
    grid-column: 6;
    grid-row: 1;
  }
}

@media (max-width: 560px) {
  .audit-row {
    grid-template-columns: 0.9rem 0.9rem minmax(3.25rem, auto) minmax(0, 1fr) auto auto;
    column-gap: 0.35rem;
    row-gap: 0.1rem;
    padding-block: 0.4rem;
  }

  .audit-time {
    font-size: 0.625rem;
  }

  .audit-level {
    padding-inline: 0.35rem;
  }

  .audit-duration {
    font-size: 0.625rem;
  }

  .audit-details {
    grid-template-columns: minmax(0, 1fr);
  }

  .audit-metadata {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .audit-code {
    max-height: 14rem;
  }
}
</style>