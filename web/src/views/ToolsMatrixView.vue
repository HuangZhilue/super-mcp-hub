<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  ChevronDown,
  ChevronRight,
  Cpu,
  Eye,
  ListTree,
  Play,
  RefreshCw,
  RotateCcw,
  Server,
  Sparkles,
  Wrench,
} from 'lucide-vue-next';

import {
  api,
  describeError,
  type CatalogResponse,
  type CatalogTool,
  type ExternalToolDescriptor,
  type SkillMetadata,
} from '@/api/client';
import ToggleSwitch from '@/components/ToggleSwitch.vue';
import { hub, pushToast } from '@/composables/useHub';

const catalog = ref<CatalogResponse | null>(null);
const loading = ref(true);
const error = ref<string | null>(null);
const saving = ref(false);
const profileName = ref('');

/* Per-server expanded tool inventory (single-tool granularity). */
const serverTools = ref<Record<string, ExternalToolDescriptor[]>>({});
const serverToolErrors = ref<Record<string, string>>({});
const serverBusy = ref<Record<string, 'probe' | 'restart' | 'tools' | undefined>>({});
const expandedServers = ref<Set<string>>(new Set());

const profiles = computed(() => hub.state.status?.profiles ?? []);
const activeProfile = computed(() => catalog.value?.activeProfile ?? hub.state.status?.activeProfile ?? '');

/** Local draft mirroring the active profile so toggles are instant. */
const enabledBuiltins = ref<Set<string>>(new Set());
const enabledSkills = ref<Set<string>>(new Set());
const enabledServers = ref<Record<string, '*' | string[]>>({});
const dirty = ref(false);

const allBuiltinTools = computed<CatalogTool[]>(() => catalog.value?.availableBuiltinTools ?? []);

const registeredSkills = computed<SkillMetadata[]>(() => catalog.value?.allSkills ?? []);

/** Externally imported MCP servers (registered, whether currently exposed or not). */
const externalServers = computed(() => catalog.value?.mcpServers ?? []);

const exposedCount = computed(() => {
  let count = enabledBuiltins.value.size + enabledSkills.value.size;
  for (const [serverId, whitelist] of Object.entries(enabledServers.value)) {
    if (whitelist === '*') {
      const tools = serverTools.value[serverId];
      count += tools ? tools.length : 1;
    } else {
      count += whitelist.length;
    }
  }
  return count;
});

const allBuiltinsOn = computed(
  () => allBuiltinTools.value.length > 0 && allBuiltinTools.value.every((tool) => enabledBuiltins.value.has(tool.name)),
);

function applyDraft(data: CatalogResponse): void {
  enabledBuiltins.value = new Set(data.enabledBuiltinTools);
  enabledSkills.value = new Set(data.enabledSkills);
  enabledServers.value = Object.fromEntries(
    Object.entries(data.enabledMcpServers).map(([key, value]) => [
      key,
      value === '*' ? '*' : [...value],
    ]),
  );
  dirty.value = false;
}

async function loadCatalog(): Promise<void> {
  loading.value = true;
  try {
    catalog.value = await api.catalog();
    profileName.value = catalog.value.activeProfile;
    applyDraft(catalog.value);
    error.value = null;
  } catch (err) {
    error.value = describeError(err);
  } finally {
    loading.value = false;
  }
}

/* ------------------------------ built-in tools ---------------------------- */

function toggleBuiltin(name: string): void {
  const next = new Set(enabledBuiltins.value);
  next.has(name) ? next.delete(name) : next.add(name);
  enabledBuiltins.value = next;
  dirty.value = true;
}

function toggleAllBuiltins(): void {
  enabledBuiltins.value = allBuiltinsOn.value
    ? new Set()
    : new Set(allBuiltinTools.value.map((tool) => tool.name));
  dirty.value = true;
}

function toggleSkill(id: string): void {
  const next = new Set(enabledSkills.value);
  next.has(id) ? next.delete(id) : next.add(id);
  enabledSkills.value = next;
  dirty.value = true;
}

/* ----------------------------- external servers --------------------------- */

function serverWhitelist(serverId: string): '*' | string[] | undefined {
  return enabledServers.value[serverId];
}

function isServerEnabled(serverId: string): boolean {
  return enabledServers.value[serverId] !== undefined;
}

function isToolEnabled(serverId: string, descriptor: ExternalToolDescriptor): boolean {
  const whitelist = enabledServers.value[serverId];
  if (whitelist === undefined) return false;
  if (whitelist === '*') return true;
  return whitelist.includes(descriptor.rawName) || whitelist.includes(descriptor.name);
}

function toggleServer(serverId: string, on: boolean): void {
  const next = { ...enabledServers.value };
  if (!on) {
    delete next[serverId];
  } else if (serverTools.value[serverId]) {
    next[serverId] = serverTools.value[serverId]!.map((tool) => tool.rawName);
  } else {
    // Tools are not enumerated yet: expose everything and fetch the list so the
    // single-tool matrix can take over from here.
    next[serverId] = '*';
    void loadServerTools(serverId);
    pushToast('info', `${serverId}：已先启用全部工具，正在枚举工具清单以便逐个勾选。`);
  }
  enabledServers.value = next;
  dirty.value = true;
}

function toggleServerAllTools(serverId: string, on: boolean): void {
  const next = { ...enabledServers.value };
  if (!on) {
    delete next[serverId];
  } else {
    next[serverId] = '*';
  }
  enabledServers.value = next;
  dirty.value = true;
}

function toggleServerTool(serverId: string, descriptor: ExternalToolDescriptor): void {
  const tools = serverTools.value[serverId] ?? [];
  const current = enabledServers.value[serverId];
  const isAll = current === '*';
  const selected = isAll ? tools.map((tool) => tool.rawName) : [...(current ?? [])];

  const index = selected.indexOf(descriptor.rawName);
  if (index >= 0) selected.splice(index, 1);
  else selected.push(descriptor.rawName);

  const next = { ...enabledServers.value };
  if (selected.length === 0) delete next[serverId];
  else if (selected.length === tools.length && tools.length > 0) next[serverId] = '*';
  else next[serverId] = selected;
  enabledServers.value = next;
  dirty.value = true;
}

async function expandServer(serverId: string): Promise<void> {
  const next = new Set(expandedServers.value);
  if (next.has(serverId)) {
    next.delete(serverId);
    expandedServers.value = next;
    return;
  }
  next.add(serverId);
  expandedServers.value = next;
  if (!serverTools.value[serverId]) await loadServerTools(serverId);
}

async function loadServerTools(serverId: string, refresh = false): Promise<void> {
  serverBusy.value = { ...serverBusy.value, [serverId]: 'tools' };
  try {
    const data = await api.mcpTools(serverId, refresh);
    serverTools.value = { ...serverTools.value, [serverId]: data.tools };
    const errors = { ...serverToolErrors.value };
    delete errors[serverId];
    serverToolErrors.value = errors;
    if (refresh) pushToast('ok', `${serverId}：已刷新 ${data.tools.length} 个工具`);
  } catch (err) {
    serverToolErrors.value = { ...serverToolErrors.value, [serverId]: describeError(err) };
    pushToast('bad', `${serverId} 工具枚举失败：${describeError(err)}`);
  } finally {
    serverBusy.value = { ...serverBusy.value, [serverId]: undefined };
  }
}

async function probeServer(serverId: string): Promise<void> {
  serverBusy.value = { ...serverBusy.value, [serverId]: 'probe' };
  try {
    const result = await api.probeMcp(serverId);
    if (result.ok) {
      pushToast('ok', `${serverId} 探活成功：${result.toolCount} 个工具 / ${result.latencyMs}ms`);
      await loadServerTools(serverId, true);
    } else {
      pushToast('bad', `${serverId} 探活失败：${result.error ?? 'unknown error'}`);
    }
  } catch (err) {
    pushToast('bad', `${serverId} 探活失败：${describeError(err)}`);
  } finally {
    serverBusy.value = { ...serverBusy.value, [serverId]: undefined };
  }
}

async function restartServer(serverId: string): Promise<void> {
  serverBusy.value = { ...serverBusy.value, [serverId]: 'restart' };
  try {
    const result = await api.restartMcp(serverId);
    pushToast(result.ok ? 'ok' : 'bad', `${serverId} 重启：${result.ok ? '成功' : result.error ?? '失败'}`);
    if (result.ok) await loadServerTools(serverId, true);
  } catch (err) {
    pushToast('bad', `${serverId} 重启失败：${describeError(err)}`);
  } finally {
    serverBusy.value = { ...serverBusy.value, [serverId]: undefined };
  }
}

/* ------------------------- annotation overrides --------------------------- */

const overrideBusy = ref<string | null>(null);

function annotationOverride(serverId: string, descriptor: ExternalToolDescriptor): boolean | undefined {
  const entry = externalServers.value.find((server) => server.serverId === serverId);
  const overrides = entry?.annotationOverrides ?? {};
  const raw = overrides[descriptor.rawName] as { readOnlyHint?: boolean } | undefined;
  const namespaced = overrides[descriptor.name] as { readOnlyHint?: boolean } | undefined;
  return namespaced?.readOnlyHint ?? raw?.readOnlyHint;
}

function effectiveReadOnly(serverId: string, descriptor: ExternalToolDescriptor): boolean {
  const override = annotationOverride(serverId, descriptor);
  return override ?? descriptor.annotations.readOnlyHint === true;
}

async function toggleReadOnly(serverId: string, descriptor: ExternalToolDescriptor): Promise<void> {
  const key = `${serverId}::${descriptor.rawName}`;
  overrideBusy.value = key;
  try {
    await api.setAnnotations(serverId, descriptor.rawName, {
      readOnlyHint: !effectiveReadOnly(serverId, descriptor),
    });
    await loadCatalog();
    if (expandedServers.value.has(serverId)) await loadServerTools(serverId, true);
    pushToast('ok', `${descriptor.rawName}：已覆写 readOnlyHint`);
  } catch (err) {
    pushToast('bad', `覆写注解失败：${describeError(err)}`);
  } finally {
    overrideBusy.value = null;
  }
}

/* --------------------------------- save ---------------------------------- */

async function save(): Promise<void> {
  if (!activeProfile.value) return;
  saving.value = true;
  try {
    const payload: Record<string, unknown> = {
      enabledBuiltinTools: [...enabledBuiltins.value],
      enabledMcpServers: enabledServers.value,
      enabledSkills: [...enabledSkills.value],
    };
    await api.saveProfile(activeProfile.value, payload);
    await loadCatalog();
    await hub.refresh();
    pushToast(
      'ok',
      `Profile「${activeProfile.value}」已保存（暴露 ${exposedCount.value} 个工具，Gemini 下一次 tools/list 立即生效）`,
    );
  } catch (err) {
    pushToast('bad', `保存失败：${describeError(err)}`);
  } finally {
    saving.value = false;
  }
}

function resetDraft(): void {
  if (catalog.value) applyDraft(catalog.value);
}

async function selectProfile(): Promise<void> {
  if (profileName.value === activeProfile.value) return;
  if (dirty.value) {
    pushToast('warn', '当前有未保存的变更，已先切换到所选 Profile 并丢弃本地草稿。');
  }
  const ok = await hub.activateProfile(profileName.value);
  if (ok) await loadCatalog();
  else profileName.value = activeProfile.value;
}

onMounted(async () => {
  await Promise.all([hub.refresh(), loadCatalog()]);
});
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h1 class="text-base font-semibold tracking-tight">暴露开关矩阵</h1>
        <p class="text-2xs text-ink-400">
          按「内置开发底座 / 外部 MCP 服务器 / 本地 Skills 与规则」精确控制 Gemini 可见的工具。
          <span class="text-warn">更改保存后立即生效</span>，无需重启。
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <label class="flex items-center gap-1.5 text-2xs text-ink-400">
          Profile
          <select
            v-model="profileName"
            class="input mono w-40 py-1"
            :disabled="saving"
                      @change="selectProfile"
          >
            <option v-for="item in profiles" :key="item.name" :value="item.name">
              {{ item.name }}
            </option>
          </select>
        </label>
        <span class="badge" :class="dirty ? 'badge-warn' : 'badge-idle'">
          {{ dirty ? '未保存' : '已同步' }}
        </span>
        <button class="btn" :disabled="saving || !dirty" @click="resetDraft">
          <RotateCcw :size="13" />还原
        </button>
        <button class="btn btn-primary" :disabled="saving || !dirty" @click="save">
          {{ saving ? '保存中…' : `保存（暴露 ${exposedCount}）` }}
        </button>
      </div>
    </div>

    <p v-if="error" class="rounded-md border border-bad/40 bg-bad/10 px-3 py-2 text-xs text-bad">
      {{ error }}
    </p>

    <div class="grid gap-3 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <!-- ============ Built-in dev tools ============ -->
      <section class="panel overflow-hidden">
        <div class="panel-head">
          <h2 class="panel-title">
            <Wrench :size="15" class="text-accent" />
            内置开发底座
            <span class="badge badge-idle">{{ enabledBuiltins.size }}/{{ allBuiltinTools.length }}</span>
          </h2>
          <button class="btn btn-ghost btn-xs" :disabled="loading" @click="toggleAllBuiltins">
            {{ allBuiltinsOn ? '全部关闭' : '全部开启' }}
          </button>
        </div>
        <div class="max-h-[26rem] overflow-auto">
          <ul class="divide-y divide-ink-800">
            <li v-for="tool in allBuiltinTools" :key="tool.name" class="px-4 py-1.5">
              <div class="flex items-start gap-2">
                <ToggleSwitch
                  size="sm"
                  :value="enabledBuiltins.has(tool.name)"
                  on-label=""
                  off-label=""
                  @change="toggleBuiltin(tool.name)"
                />
                <div class="min-w-0 flex-1">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="mono text-xs font-medium text-ink-100">{{ tool.name }}</span>
                    <span
                      class="badge"
                      :class="tool.annotations.readOnlyHint ? 'badge-ok' : 'badge-warn'"
                    >
                      {{ tool.annotations.readOnlyHint ? '只读' : '可写' }}
                    </span>
                    <span v-if="tool.annotations.destructiveHint" class="badge badge-bad">破坏性</span>
                  </div>
                  <p class="mt-0.5 line-clamp-2 text-2xs text-ink-400">{{ tool.description }}</p>
                </div>
              </div>
            </li>
          </ul>
          <p v-if="!loading && allBuiltinTools.length === 0" class="px-4 py-8 text-center text-2xs text-ink-500">
            未加载到内置工具
          </p>
        </div>
      </section>

      <!-- ============ Skills ============ -->
      <section class="panel overflow-hidden">
        <div class="panel-head">
          <h2 class="panel-title">
            <Sparkles :size="15" class="text-violet" />
            本地 Skills 与规则
            <span class="badge badge-idle">{{ enabledSkills.size }}/{{ registeredSkills.length }}</span>
          </h2>
          <span class="text-2xs text-ink-500">只读，限定于 Skill 目录内</span>
        </div>
        <div class="max-h-[26rem] overflow-auto">
          <ul v-if="registeredSkills.length" class="divide-y divide-ink-800">
            <li v-for="skill in registeredSkills" :key="skill.id" class="px-4 py-1.5">
              <div class="flex items-start gap-2">
                <ToggleSwitch
                  size="sm"
                  :value="enabledSkills.has(skill.id)"
                  on-label=""
                  off-label=""
                  @change="toggleSkill(skill.id)"
                />
                <div class="min-w-0 flex-1">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="mono text-xs font-medium text-ink-100">{{ skill.id }}</span>
                    <span class="badge badge-idle">{{ skill.kind }}</span>
                    <span v-if="skill.enabled === false" class="badge badge-warn">注册已禁用</span>
                    <span v-if="skill.error" class="badge badge-bad" :title="skill.error">不可读</span>
                  </div>
                  <p class="mt-0.5 line-clamp-2 text-2xs text-ink-400">
                    {{ skill.description || '（无描述）' }}
                  </p>
                  <p v-if="skill.tags.length" class="mt-0.5 flex flex-wrap gap-1">
                    <span v-for="tag in skill.tags" :key="tag" class="badge badge-accent">{{ tag }}</span>
                  </p>
                </div>
              </div>
            </li>
          </ul>
          <p v-else class="px-4 py-8 text-center text-2xs text-ink-500">
            尚未注册任何 Skill。可在「资产扫描」页导入，或直接在 <span class="mono">hub.config.json</span>
            的 <span class="mono">skills</span> 中登记路径。
          </p>
        </div>
        <div class="border-t border-ink-700 px-4 py-2 text-2xs text-ink-500">
          <Cpu :size="11" class="mr-1 inline" />
          Skill 目录独立于 <span class="mono">workspaceRoots</span>，但读取严格限制在各自 Skill 目录内。
        </div>
      </section>
    </div>

    <!-- ============ External MCP servers ============ -->
    <section class="panel overflow-hidden">
      <div class="panel-head">
        <h2 class="panel-title">
          <Server :size="15" class="text-ok" />
          外部 MCP 服务器
          <span class="badge badge-idle">
            {{ Object.keys(enabledServers).length }}/{{ externalServers.length }} 已启用
          </span>
        </h2>
        <span class="text-2xs text-ink-500">
          命名空间 <span class="mono">server__tool</span> · 可展开到单 Tool 粒度勾选
        </span>
      </div>

      <div v-if="externalServers.length" class="divide-y divide-ink-800">
        <div v-for="server in externalServers" :key="server.serverId" class="px-4 py-2">
          <div class="flex items-start gap-2">
            <button
              class="mt-0.5 shrink-0 rounded p-0.5 text-ink-400 hover:bg-ink-800 hover:text-ink-100"
              :aria-expanded="expandedServers.has(server.serverId)"
              @click="expandServer(server.serverId)"
            >
              <component
                :is="expandedServers.has(server.serverId) ? ChevronDown : ChevronRight"
                :size="14"
              />
            </button>
            <ToggleSwitch
              size="sm"
              :value="isServerEnabled(server.serverId)"
              on-label=""
              off-label=""
              @change="toggleServer(server.serverId, $event)"
            />
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="mono text-xs font-medium text-ink-100">{{ server.serverId }}</span>
                <span class="badge badge-idle">{{ server.transport }}</span>
                <span
                  class="badge"
                  :class="server.status?.connected ? 'badge-ok' : 'badge-idle'"
                >
                  {{ server.status?.connected ? '已连接' : '未连接' }}
                </span>
                <span v-if="server.status?.pid" class="mono text-2xs text-ink-500">
                  PID {{ server.status.pid }}
                </span>
                <span
                  v-if="serverWhitelist(server.serverId) === '*'"
                  class="badge badge-accent"
                >
                  全部工具
                </span>
                <span
                  v-else-if="serverWhitelist(server.serverId)"
                  class="badge badge-accent"
                >
                  {{ (serverWhitelist(server.serverId) as string[]).length }} 个白名单工具
                </span>
                <span v-if="server.status?.lastError" class="badge badge-bad" :title="server.status.lastError">
                  异常
                </span>
              </div>
              <p class="mt-0.5 truncate mono text-2xs text-ink-500">
                {{
                  server.transport === 'http'
                    ? (server.url as string) || (server.serverUrl as string) || '—'
                    : `${server.command ?? ''} ${(server.args ?? []).join(' ')}`.trim() || '—'
                }}
              </p>
            </div>
            <div class="flex shrink-0 flex-wrap items-center gap-1">
              <button
                class="btn btn-xs"
                :disabled="Boolean(serverBusy[server.serverId])"
                title="探活并刷新工具清单"
                @click="probeServer(server.serverId)"
              >
                <Play :size="11" :class="serverBusy[server.serverId] === 'probe' ? 'animate-pulse' : ''" />
                探活
              </button>
              <button
                class="btn btn-xs"
                :disabled="Boolean(serverBusy[server.serverId])"
                title="重启连接并强杀进程树"
                @click="restartServer(server.serverId)"
              >
                <RefreshCw :size="11" :class="serverBusy[server.serverId] === 'restart' ? 'animate-spin' : ''" />
                重启
              </button>
              <button
                class="btn btn-xs"
                :disabled="Boolean(serverBusy[server.serverId])"
                title="强制刷新工具清单"
                @click="loadServerTools(server.serverId, true)"
              >
                <ListTree :size="11" />
                刷新工具
              </button>
            </div>
          </div>

          <!-- Expanded single-tool matrix -->
          <div v-if="expandedServers.has(server.serverId)" class="mt-2 rounded-md border border-ink-700 bg-ink-900">
            <div
              class="flex items-center justify-between gap-2 border-b border-ink-800 px-3 py-1.5 text-2xs text-ink-400"
            >
              <span>
                单 Tool 粒度
                <span class="mono">
                  {{ serverTools[server.serverId]?.length ?? 0 }}
                </span>
                个工具
              </span>
              <div class="flex items-center gap-2">
                <button class="btn btn-ghost btn-xs" @click="toggleServerAllTools(server.serverId, true)">
                  全选
                </button>
                <button class="btn btn-ghost btn-xs" @click="toggleServerAllTools(server.serverId, false)">
                  全不选
                </button>
              </div>
            </div>

            <p
              v-if="serverToolErrors[server.serverId]"
              class="px-3 py-2 text-2xs text-bad"
            >
              枚举失败：{{ serverToolErrors[server.serverId] }}
            </p>
            <p
              v-else-if="serverBusy[server.serverId] === 'tools'"
              class="px-3 py-3 text-2xs text-ink-400"
            >
              正在枚举工具清单…
            </p>
            <ul v-else-if="serverTools[server.serverId]?.length" class="divide-y divide-ink-800/70">
              <li
                v-for="tool in serverTools[server.serverId]"
                :key="tool.name"
                class="flex items-start gap-2 px-3 py-1.5"
              >
                <input
                  type="checkbox"
                  class="mt-1 shrink-0 accent-accent"
                  :checked="isToolEnabled(server.serverId, tool)"
                  @change="toggleServerTool(server.serverId, tool)"
                />
                <div class="min-w-0 flex-1">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="mono text-2xs font-medium text-ink-100">{{ tool.rawName }}</span>
                    <span class="mono text-2xs text-ink-500">→ {{ tool.name }}</span>
                  </div>
                  <p class="mt-0.5 line-clamp-2 text-2xs text-ink-400">
                    {{ tool.description || '（无描述）' }}
                  </p>
                </div>
                <button
                  class="badge shrink-0"
                  :class="effectiveReadOnly(server.serverId, tool) ? 'badge-ok' : 'badge-warn'"
                  :disabled="overrideBusy === `${server.serverId}::${tool.rawName}`"
                  title="手动覆写 readOnlyHint，可减少 Gemini 弹窗打断"
                  @click="toggleReadOnly(server.serverId, tool)"
                >
                  <Eye :size="10" />
                  {{ effectiveReadOnly(server.serverId, tool) ? 'readOnly' : 'readWrite' }}
                  <span v-if="annotationOverride(server.serverId, tool) !== undefined" class="text-accent">
                    ·覆写
                  </span>
                </button>
              </li>
            </ul>
            <div v-else class="px-3 py-3 text-2xs text-ink-500">
              尚未枚举工具。点击「探活」建立连接并拉取工具清单。
            </div>
          </div>
        </div>
      </div>

      <p v-else class="px-4 py-8 text-center text-2xs text-ink-500">
        尚未注册外部 MCP。前往
        <router-link to="/discovery" class="text-accent hover:underline">资产扫描</router-link>
        一键导入本机配置。
      </p>
    </section>

    <!-- Sticky save bar -->
    <div
      v-if="dirty"
      class="sticky bottom-2 z-20 flex items-center justify-between gap-3 rounded-md border border-accent/40 bg-ink-850/95 px-3 py-2 text-xs shadow-panel backdrop-blur"
    >
      <span class="text-ink-300">
        Profile <span class="mono text-ink-100">{{ activeProfile }}</span> 有未保存的暴露变更
      </span>
      <div class="flex items-center gap-2">
        <button class="btn btn-xs" @click="resetDraft">还原</button>
        <button class="btn btn-primary btn-xs" :disabled="saving" @click="save">
          {{ saving ? '保存中…' : '保存并立即生效' }}
        </button>
      </div>
    </div>
  </div>
</template>