<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  Check,
  Copy,
  Pencil,
  Plus,
  Trash2,
  Users,
  Wrench,
  Zap,
} from 'lucide-vue-next';

import {
  api,
  describeError,
  type HubConfigPayload,
  type ProfileConfig,
} from '@/api/client';
import ConfirmDialog from '@/components/ConfirmDialog.vue';
import { hub, pushToast } from '@/composables/useHub';

interface Draft {
  name: string;
  label: string;
  codingMode: '' | 'direct' | 'handoff';
}

const config = ref<HubConfigPayload | null>(null);
const loading = ref(true);
const error = ref<string | null>(null);
const busy = ref(false);

const draft = ref<Draft | null>(null);
const isNew = ref(false);
const deleteTarget = ref<string | null>(null);

const profiles = computed(() =>
  Object.entries(config.value?.profiles ?? {}).map(([name, profile]) => ({ name, ...profile })),
);

const activeProfile = computed(() => config.value?.activeProfile ?? '');

const editingName = computed(() => draft.value?.name ?? '');

const toolUsage = (profile: ProfileConfig): { builtin: number; servers: number; skills: number } => ({
  builtin: profile.enabledBuiltinTools.includes('*') ? -1 : profile.enabledBuiltinTools.length,
  servers: Object.keys(profile.enabledMcpServers).length,
  skills: profile.enabledSkills.includes('*') ? -1 : profile.enabledSkills.length,
});

const toolLabel = (count: number): string => (count < 0 ? '全部' : String(count));

async function loadConfig(): Promise<void> {
  loading.value = true;
  try {
    const data = await api.getConfig();
    config.value = data.config;
    error.value = null;
  } catch (err) {
    error.value = describeError(err);
  } finally {
    loading.value = false;
  }
}

function startCreate(): void {
  isNew.value = true;
  const base = profiles.value.find((item) => item.name === activeProfile.value);
  draft.value = {
    name: '',
    label: (base?.label ?? '') === '' ? '' : `${base?.label ?? ''} 副本`,
    codingMode: base?.codingMode ?? '',
  };
}

function startClone(name: string): void {
  isNew.value = true;
  const source = config.value?.profiles[name];
  draft.value = {
    name: `${name}-copy`,
    label: `${source?.label ?? name} 副本`,
    codingMode: source?.codingMode ?? '',
  };
}

function startEdit(name: string): void {
  isNew.value = false;
  const profile = config.value?.profiles[name];
  if (!profile) return;
  draft.value = {
    name,
    label: profile.label ?? '',
    codingMode: profile.codingMode ?? '',
  };
}

/** Clone copies the full profile payload (tools included) — not just metadata. */
async function cloneWithTools(): Promise<void> {
  if (!draft.value) return;
  const source = config.value?.profiles[draft.value.name.replace(/-copy$/, '')];
  if (!source) return;
  busy.value = true;
  try {
    await api.saveProfile(draft.value.name, {
      label: draft.value.label || draft.value.name,
      ...(draft.value.codingMode ? { codingMode: draft.value.codingMode } : {}),
      enabledBuiltinTools: [...source.enabledBuiltinTools],
      enabledMcpServers: structuredClone(source.enabledMcpServers),
      enabledSkills: [...source.enabledSkills],
    });
    pushToast('ok', `已复制 Profile 为「${draft.value.name}」`);
    draft.value = null;
    isNew.value = false;
    await loadConfig();
    await hub.refresh();
  } catch (err) {
    pushToast('bad', `复制失败：${describeError(err)}`);
  } finally {
    busy.value = false;
  }
}

async function saveDraft(): Promise<void> {
  if (!draft.value) return;
  const name = draft.value.name.trim();
  if (!name) {
    pushToast('warn', 'Profile 名称不能为空。');
    return;
  }
  if (isNew.value && config.value?.profiles[name]) {
    pushToast('warn', `Profile「${name}」已存在。`);
    return;
  }

  busy.value = true;
  try {
    if (isNew.value) {
      await api.saveProfile(name, {
        label: draft.value.label.trim() || name,
        ...(draft.value.codingMode ? { codingMode: draft.value.codingMode } : {}),
        enabledBuiltinTools: [],
        enabledMcpServers: {},
        enabledSkills: [],
      });
      pushToast('ok', `已创建 Profile「${name}」，请前往暴露矩阵勾选工具。`);
    } else if (draft.value.codingMode) {
      await api.saveProfile(name, {
        label: draft.value.label.trim() || name,
        codingMode: draft.value.codingMode,
      });
      pushToast('ok', `已更新 Profile「${name}」`);
    } else {
      // Clearing the override must actually delete the key so it inherits again.
      await api.saveProfile(name, {
        label: draft.value.label.trim() || name,
        codingMode: undefined,
      });
      pushToast('ok', `已更新 Profile「${name}」（继承全局协作模式）`);
    }
    draft.value = null;
    isNew.value = false;
    await loadConfig();
    await hub.refresh();
  } catch (err) {
    pushToast('bad', `保存失败：${describeError(err)}`);
  } finally {
    busy.value = false;
  }
}

async function activate(name: string): Promise<void> {
  busy.value = true;
  try {
    await api.activateProfile(name);
    await loadConfig();
    await hub.refresh();
    pushToast('ok', `已激活 Profile「${name}」`);
  } catch (err) {
    pushToast('bad', `激活失败：${describeError(err)}`);
  } finally {
    busy.value = false;
  }
}

async function confirmDelete(): Promise<void> {
  const name = deleteTarget.value;
  if (!name) return;
  busy.value = true;
  try {
    await api.deleteProfile(name);
    deleteTarget.value = null;
    await loadConfig();
    await hub.refresh();
    pushToast('ok', `已删除 Profile「${name}」`);
  } catch (err) {
    pushToast('bad', `删除失败：${describeError(err)}`);
  } finally {
    busy.value = false;
  }
}

onMounted(async () => {
  await Promise.all([loadConfig(), hub.refresh()]);
});
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h1 class="text-base font-semibold tracking-tight">场景 Profile</h1>
        <p class="text-2xs text-ink-400">
          每个 Profile 独立配置暴露工具集与协作模式（默认继承全局 <span class="mono">direct</span>，也可针对特定场景设为
          <span class="mono">handoff</span>）。Gemini 的 <span class="mono">tools/list</span> 永远读取当前激活的 Profile。
        </p>
      </div>
      <button class="btn btn-primary" :disabled="busy" @click="startCreate">
        <Plus :size="13" />新建 Profile
      </button>
    </div>

    <p v-if="error" class="rounded-md border border-bad/40 bg-bad/10 px-3 py-2 text-xs text-bad">
      {{ error }}
    </p>

    <!-- Editor -->
    <section v-if="draft" class="panel">
      <div class="panel-head">
        <h2 class="panel-title">
          <Pencil :size="15" class="text-accent" />
          {{ isNew ? '新建 Profile' : `编辑 Profile「${editingName}」` }}
        </h2>
        <div class="flex items-center gap-2">
          <button class="btn btn-xs" :disabled="busy" @click="draft = null">取消</button>
          <button class="btn btn-primary btn-xs" :disabled="busy" @click="saveDraft">
            <Check :size="11" />{{ isNew ? '创建' : '保存' }}
          </button>
        </div>
      </div>
      <div class="grid gap-3 px-4 py-3 sm:grid-cols-3">
        <div>
          <label class="label">Profile 名称（标识）</label>
          <input
            v-model="draft.name"
            class="input mono"
            :disabled="!isNew"
            placeholder="例如 coding / review / ops"
          />
        </div>
        <div>
          <label class="label">显示名称</label>
          <input v-model="draft.label" class="input" placeholder="例如 代码开发与测试" />
        </div>
        <div>
          <label class="label">协作模式（可覆盖全局）</label>
          <select v-model="draft.codingMode" class="input">
            <option value="">继承全局（{{ config?.codingMode ?? 'direct' }}）</option>
            <option value="direct">direct · Gemini 直接修改代码</option>
            <option value="handoff">handoff · GEMINI_TASK.md 双端接力</option>
          </select>
        </div>
      </div>
      <div
        v-if="isNew && draft.name.endsWith('-copy')"
        class="flex items-center justify-between gap-2 border-t border-ink-700 px-4 py-2"
      >
        <p class="text-2xs text-ink-400">
          检测到复制操作：可同时复制源 Profile 的全部工具勾选。
        </p>
        <button class="btn btn-xs" :disabled="busy" @click="cloneWithTools">
          <Copy :size="11" />连同工具勾选一起复制
        </button>
      </div>
    </section>

    <!-- Profile cards -->
    <div class="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
      <article
        v-for="profile in profiles"
        :key="profile.name"
        class="panel flex flex-col"
        :class="profile.name === activeProfile ? 'border-accent/50' : ''"
      >
        <div class="flex items-start justify-between gap-2 px-4 py-3">
          <div class="min-w-0">
            <div class="flex items-center gap-1.5">
              <h3 class="mono truncate text-sm font-semibold text-ink-100">{{ profile.name }}</h3>
              <span v-if="profile.name === activeProfile" class="badge badge-ok">
                <Zap :size="10" />激活中
              </span>
            </div>
            <p class="mt-0.5 truncate text-2xs text-ink-400">{{ profile.label || '（无显示名）' }}</p>
          </div>
          <span
            class="badge shrink-0"
            :class="
              (profile.codingMode ?? config?.codingMode ?? 'direct') === 'direct'
                ? 'badge-accent'
                : 'badge-violet'
            "
          >
            {{ profile.codingMode ?? `继承 ${config?.codingMode ?? 'direct'}` }}
          </span>
        </div>

        <dl class="grid grid-cols-3 gap-2 px-4 pb-2 text-center">
          <div class="rounded-md border border-ink-700 bg-ink-900 px-1 py-1.5">
            <dt class="text-2xs text-ink-500">内置工具</dt>
            <dd class="text-sm font-semibold tabular-nums">
              {{ toolLabel(toolUsage(profile).builtin) }}
            </dd>
          </div>
          <div class="rounded-md border border-ink-700 bg-ink-900 px-1 py-1.5">
            <dt class="text-2xs text-ink-500">外部 MCP</dt>
            <dd class="text-sm font-semibold tabular-nums">{{ toolUsage(profile).servers }}</dd>
          </div>
          <div class="rounded-md border border-ink-700 bg-ink-900 px-1 py-1.5">
            <dt class="text-2xs text-ink-500">Skills</dt>
            <dd class="text-sm font-semibold tabular-nums">{{ toolLabel(toolUsage(profile).skills) }}</dd>
          </div>
        </dl>

        <div class="mt-auto flex flex-wrap items-center gap-1 border-t border-ink-700 px-3 py-2">
          <button
            class="btn btn-xs"
            :disabled="busy || profile.name === activeProfile"
            @click="activate(profile.name)"
          >
            <Zap :size="11" />激活
          </button>
          <button class="btn btn-xs" :disabled="busy" @click="startEdit(profile.name)">
            <Pencil :size="11" />编辑
          </button>
          <button class="btn btn-xs" :disabled="busy" @click="startClone(profile.name)">
            <Copy :size="11" />复制
          </button>
          <router-link to="/tools" class="btn btn-xs">
            <Wrench :size="11" />工具矩阵
          </router-link>
          <button
            class="btn btn-danger btn-xs ml-auto"
            :disabled="busy || profile.name === activeProfile"
            :title="profile.name === activeProfile ? '不能删除正在激活的 Profile' : '删除 Profile'"
            @click="deleteTarget = profile.name"
          >
            <Trash2 :size="11" />
          </button>
        </div>
      </article>

      <p
        v-if="!loading && profiles.length === 0"
        class="panel px-4 py-10 text-center text-2xs text-ink-500"
      >
        尚无 Profile。点击右上角「新建 Profile」开始。
      </p>
    </div>

    <section class="panel">
      <div class="panel-head">
        <h2 class="panel-title">
          <Users :size="15" class="text-violet" />
          协作模式说明
        </h2>
      </div>
      <div class="grid gap-3 px-4 py-3 md:grid-cols-2">
        <div class="rounded-md border border-accent/30 bg-accent-dim/40 px-3 py-2">
          <p class="text-xs font-semibold text-accent">direct · Gemini 直接修改代码（默认）</p>
          <p class="mt-1 text-2xs leading-relaxed text-ink-300">
            指导 Gemini 先用 <span class="mono">fs_batch_read</span> /
            <span class="mono">fs_search</span> 调研，动手前 <span class="mono">git_checkpoint</span> 存档，
            优先用 <span class="mono">fs_edit</span> 直接完成修改，跑测试验证后展示 Diff 与审阅链接。
          </p>
        </div>
        <div class="rounded-md border border-violet/30 bg-violet-dim/40 px-3 py-2">
          <p class="text-xs font-semibold text-violet">handoff · GEMINI_TASK.md 双端接力</p>
          <p class="mt-1 text-2xs leading-relaxed text-ink-300">
            小范围改动仍可直接修改；涉及跨多文件大型重构时，先产出完整方案写入项目根目录
            <span class="mono">GEMINI_TASK.md</span> 交由本地 Antigravity 执行，完成后用
            <span class="mono">git_diff</span> 验收。
          </p>
        </div>
      </div>
    </section>

    <ConfirmDialog
      :open="deleteTarget !== null"
      title="删除 Profile"
      :description="`确认删除 Profile「${deleteTarget ?? ''}」？该 Profile 的工具勾选配置会一并移除，且无法撤销。正在激活的 Profile 不可删除。`"
      confirm-label="删除"
      :busy="busy"
      @close="deleteTarget = null"
      @confirm="confirmDelete"
    />
  </div>
</template>