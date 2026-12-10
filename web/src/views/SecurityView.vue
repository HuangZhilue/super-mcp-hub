<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  FolderOpen,
  FolderTree,
  GitBranch,
  Globe,
  Plus,
  Save,
  ShieldCheck,
  TriangleAlert,
  Wrench,
  X,
} from 'lucide-vue-next';

import { api, describeError, type HubConfigPayload } from '@/api/client';
import ToggleSwitch from '@/components/ToggleSwitch.vue';
import { hub, pushToast } from '@/composables/useHub';

const config = ref<HubConfigPayload | null>(null);
const loading = ref(true);
const saving = ref(false);
const error = ref<string | null>(null);

const workspaceRoots = ref<string[]>([]);
const protectedBranches = ref<string[]>([]);
const blockedPatterns = ref<string[]>([]);
const publicDiffReview = ref(false);
const allowReviewActions = ref(false);
const codingMode = ref<'direct' | 'handoff'>('direct');

const pickingRoot = ref(false);
const newBranch = ref('');
const newPattern = ref('');
const newPatternError = ref<string | null>(null);

const dirty = ref(false);
const patternErrors = ref<Record<number, string>>({});

const effectiveMode = computed(() => codingMode.value);

function applyConfig(data: HubConfigPayload): void {
  config.value = data;
  workspaceRoots.value = [...data.workspaceRoots];
  protectedBranches.value = [...data.protectedBranches];
  blockedPatterns.value = [...data.blockedCommandPatterns];
  publicDiffReview.value = data.publicDiffReview;
  allowReviewActions.value = data.allowReviewActions;
  codingMode.value = data.codingMode;
  dirty.value = false;
  patternErrors.value = {};
}

async function load(): Promise<void> {
  loading.value = true;
  try {
    const data = await api.getConfig();
    applyConfig(data.config);
    error.value = null;
  } catch (err) {
    error.value = describeError(err);
  } finally {
    loading.value = false;
  }
}

function validatePatterns(): boolean {
  const errors: Record<number, string> = {};
  blockedPatterns.value.forEach((pattern, index) => {
    if (pattern.trim() === '') return;
    try {
      new RegExp(pattern);
    } catch (err) {
      errors[index] = err instanceof Error ? err.message : String(err);
    }
  });
  patternErrors.value = errors;
  return Object.keys(errors).length === 0;
}

function markDirty(): void {
  dirty.value = true;
  if (blockedPatterns.value.length > 0) validatePatterns();
}

function addRoot(value: string): void {
  const root = value.trim();
  if (!root) return;
  if (workspaceRoots.value.includes(root)) {
    pushToast('warn', '该目录已在白名单中。');
    return;
  }
  workspaceRoots.value = [...workspaceRoots.value, root];
  markDirty();
}

async function pickRoot(): Promise<void> {
  pickingRoot.value = true;
  try {
    const { path } = await api.pickWorkspaceDirectory();
    if (path) addRoot(path);
  } catch (err) {
    pushToast('bad', `选择工作区目录失败：${describeError(err)}`);
  } finally {
    pickingRoot.value = false;
  }
}

function addBranch(): void {
  const value = newBranch.value.trim();
  if (!value) return;
  if (protectedBranches.value.includes(value)) {
    pushToast('warn', '该分支已在受保护列表中。');
    return;
  }
  protectedBranches.value = [...protectedBranches.value, value];
  newBranch.value = '';
  markDirty();
}

function removeRoot(index: number): void {
  workspaceRoots.value = workspaceRoots.value.filter((_, i) => i !== index);
  markDirty();
}

function removeBranch(index: number): void {
  protectedBranches.value = protectedBranches.value.filter((_, i) => i !== index);
  markDirty();
}

function addPattern(): void {
  const value = newPattern.value.trim();
  if (!value) return;
  try {
    new RegExp(value);
  } catch (err) {
    newPatternError.value = err instanceof Error ? err.message : String(err);
    return;
  }
  newPatternError.value = null;
  blockedPatterns.value = [...blockedPatterns.value, value];
  newPattern.value = '';
  markDirty();
}

function removePattern(index: number): void {
  blockedPatterns.value = blockedPatterns.value.filter((_, i) => i !== index);
  markDirty();
}

function setCodingMode(mode: 'direct' | 'handoff'): void {
  codingMode.value = mode;
  dirty.value = true;
}

async function save(): Promise<void> {
  if (!validatePatterns()) {
    pushToast('bad', '存在非法的正则表达式，请先修正。');
    return;
  }
  saving.value = true;
  try {
    await api.updateSecurity({
      codingMode: codingMode.value,
      workspaceRoots: workspaceRoots.value,
      protectedBranches: protectedBranches.value,
      blockedCommandPatterns: blockedPatterns.value.filter((item) => item.trim() !== ''),
      publicDiffReview: publicDiffReview.value,
      allowReviewActions: allowReviewActions.value,
    });
    const data = await api.getConfig();
    applyConfig(data.config);
    await hub.refreshSecurityFlags();
    await hub.refresh();
    pushToast('ok', '安全策略已保存并立即生效');
  } catch (err) {
    pushToast('bad', `保存失败：${describeError(err)}`);
  } finally {
    saving.value = false;
  }
}

function reset(): void {
  if (config.value) applyConfig(config.value);
}

onMounted(async () => {
  await Promise.all([load(), hub.refresh()]);
});
</script>

<template>
  <div class="min-w-0 space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h1 class="text-base font-semibold tracking-tight">安全策略与工作区</h1>
        <p class="text-2xs text-ink-400">
          工作区沙箱、受保护分支、命令黑名单与公网 Diff 审阅开关。凭据与主密码只能来自
          <span class="mono">.env</span>，不会写入此处。
        </p>
      </div>
      <div class="flex items-center gap-2">
        <span class="badge" :class="dirty ? 'badge-warn' : 'badge-idle'">
          {{ dirty ? '未保存' : '已同步' }}
        </span>
        <button class="btn" :disabled="saving || !dirty" @click="reset">还原</button>
        <button class="btn btn-primary" :disabled="saving || !dirty" @click="save">
          <Save :size="13" />{{ saving ? '保存中…' : '保存' }}
        </button>
      </div>
    </div>

    <p v-if="error" class="rounded-md border border-bad/40 bg-bad/10 px-3 py-2 text-xs text-bad">
      {{ error }}
    </p>

    <!-- Coding mode -->
    <section class="panel">
      <div class="panel-head">
        <h2 class="panel-title">
          <Wrench :size="15" class="text-accent" />
          默认全局协作模式
        </h2>
        <span class="text-2xs text-ink-500">Profile 可单独覆盖</span>
      </div>
      <div class="grid min-w-0 gap-3 px-4 py-3 md:grid-cols-2">
        <button
          class="rounded-lg border px-3 py-3 text-left transition-colors"
          :class="
            effectiveMode === 'direct'
              ? 'border-accent/60 bg-accent-dim/50'
              : 'border-ink-700 bg-ink-900 hover:border-ink-600'
          "
          @click="setCodingMode('direct')"
        >
          <p class="flex items-center gap-1.5 text-xs font-semibold text-accent">
            <span class="h-2 w-2 rounded-full" :class="effectiveMode === 'direct' ? 'bg-accent' : 'bg-ink-600'" />
            默认：Gemini 直接修改代码
          </p>
          <p class="mt-1 text-2xs leading-relaxed text-ink-300">
            小改或大改都由 Gemini 通过 <span class="mono">fs_edit</span> 直接落地，动手前
            <span class="mono">git_checkpoint</span> 存档，改完跑测试并用 Diff 审阅链接验收。
          </p>
        </button>
        <button
          class="rounded-lg border px-3 py-3 text-left transition-colors"
          :class="
            effectiveMode === 'handoff'
              ? 'border-violet/60 bg-violet-dim/50'
              : 'border-ink-700 bg-ink-900 hover:border-ink-600'
          "
          @click="setCodingMode('handoff')"
        >
          <p class="flex items-center gap-1.5 text-xs font-semibold text-violet">
            <span class="h-2 w-2 rounded-full" :class="effectiveMode === 'handoff' ? 'bg-violet' : 'bg-ink-600'" />
            可选：大改走 GEMINI_TASK.md 双端接力
          </p>
          <p class="mt-1 text-2xs leading-relaxed text-ink-300">
            小范围改动直接修改；跨多文件大型重构先产出方案写入
            <span class="mono">GEMINI_TASK.md</span>，交由本地 Antigravity 执行，完成后
            <span class="mono">git_diff</span> 验收。
          </p>
        </button>
      </div>
    </section>

    <div class="grid min-w-0 gap-3 xl:grid-cols-2">
      <!-- Workspace roots -->
      <section class="panel">
        <div class="panel-head">
          <h2 class="panel-title">
            <FolderTree :size="15" class="text-ok" />
            工作区白名单目录 (workspaceRoots)
          </h2>
          <span class="badge badge-idle">{{ workspaceRoots.length }}</span>
        </div>
        <div class="min-w-0 space-y-2 px-4 py-3">
          <ul v-if="workspaceRoots.length" class="space-y-1">
            <li
              v-for="(root, index) in workspaceRoots"
              :key="root"
              class="flex items-center gap-2 rounded-md border border-ink-700 bg-ink-900 px-2 py-1.5"
            >
              <FolderTree :size="12" class="shrink-0 text-ink-500" />
              <code class="mono min-w-0 flex-1 truncate text-2xs text-ink-200" :title="root">{{ root }}</code>
              <button
                class="shrink-0 rounded p-0.5 text-ink-500 hover:bg-ink-800 hover:text-bad"
                title="移除"
                @click="removeRoot(index)"
              >
                <X :size="12" />
              </button>
            </li>
          </ul>
          <p v-else class="rounded-md border border-dashed border-ink-700 px-3 py-4 text-center text-2xs text-ink-500">
            尚未配置白名单。所有 <span class="mono">fs_* / git_* / exec_*</span> 调用都会被沙箱拒绝。
          </p>
          <div class="flex flex-wrap items-center gap-2">
            <button class="btn min-h-9 w-full sm:w-auto" :disabled="pickingRoot" @click="pickRoot">
              <FolderOpen :size="13" />
              {{ pickingRoot ? '正在打开文件夹…' : '浏览并添加文件夹' }}
            </button>
            <span class="text-2xs text-ink-500">通过 Windows 文件夹选择窗口添加现有目录。</span>
          </div>
          <p class="flex min-w-0 items-start gap-1.5 break-words text-2xs leading-relaxed text-ink-500">
            <ShieldCheck :size="11" class="mt-0.5 shrink-0 text-ok" />
            所有路径经 <span class="mono">fs.realpathSync</span> 校验，封死 <span class="mono">..</span>
            穿越与符号链接逃逸；<span class="mono">~/.ssh</span>、<span class="mono">~/.aws</span>、
            <span class="mono">~/.gnupg</span>、<span class="mono">~/.kube</span>、<span class="mono">~/.docker</span>、
            <span class="mono">~/.config/gh</span>、<span class="mono">~/.gemini</span> 与 Hub 自身
            <span class="mono">.env / config / data</span> 永远拒绝访问。
          </p>
        </div>
      </section>

      <!-- Protected branches -->
      <section class="panel">
        <div class="panel-head">
          <h2 class="panel-title">
            <GitBranch :size="15" class="text-warn" />
            受保护分支 (protectedBranches)
          </h2>
          <span class="badge badge-idle">{{ protectedBranches.length }}</span>
        </div>
        <div class="min-w-0 space-y-2 px-4 py-3">
          <div class="flex flex-wrap gap-1.5">
            <span
              v-for="(branch, index) in protectedBranches"
              :key="branch"
              class="badge badge-warn gap-1 pr-1"
            >
              <span class="mono">{{ branch }}</span>
              <button class="rounded-full p-0.5 hover:bg-warn/20" @click="removeBranch(index)">
                <X :size="10" />
              </button>
            </span>
            <span v-if="protectedBranches.length === 0" class="text-2xs text-ink-500">
              无受保护分支（不建议）
            </span>
          </div>
          <div class="flex items-center gap-2">
            <input
              v-model="newBranch"
              class="input mono"
              placeholder="main"
              @keydown.enter.prevent="addBranch"
            />
            <button class="btn shrink-0" @click="addBranch"><Plus :size="12" />添加</button>
          </div>
          <p class="text-2xs text-ink-500">
            <span class="mono">git_commit</span> 会硬拦截在这些分支上的直接提交，必须切到功能分支。
          </p>
        </div>
      </section>
    </div>

    <!-- Blocked command patterns -->
    <section class="panel">
      <div class="panel-head">
        <h2 class="panel-title">
          <TriangleAlert :size="15" class="text-bad" />
          命令黑名单正则 (blockedCommandPatterns)
        </h2>
        <span class="badge badge-idle">{{ blockedPatterns.length }}</span>
      </div>
      <div class="space-y-2 px-4 py-3">
        <ul v-if="blockedPatterns.length" class="space-y-1">
          <li
            v-for="(pattern, index) in blockedPatterns"
            :key="`${pattern}-${index}`"
            class="flex items-start gap-2 rounded-md border px-2 py-1.5"
            :class="patternErrors[index] ? 'border-bad/50 bg-bad/10' : 'border-ink-700 bg-ink-900'"
          >
            <code class="mono min-w-0 flex-1 break-all text-2xs text-ink-200">{{ pattern }}</code>
            <button
              class="shrink-0 rounded p-0.5 text-ink-500 hover:bg-ink-800 hover:text-bad"
              title="移除"
              @click="removePattern(index)"
            >
              <X :size="12" />
            </button>
            <p v-if="patternErrors[index]" class="basis-full text-2xs text-bad">
              非法正则：{{ patternErrors[index] }}
            </p>
          </li>
        </ul>
        <p v-else class="rounded-md border border-dashed border-ink-700 px-3 py-4 text-center text-2xs text-ink-500">
          未配置黑名单。建议至少保留 <span class="mono">rm -rf</span> / <span class="mono">format</span> /
          <span class="mono">shutdown</span> / <span class="mono">git push --force</span>。
        </p>
        <div class="flex items-start gap-2">
          <div class="min-w-0 flex-1">
            <input
              v-model="newPattern"
              class="input mono"
              placeholder="例如：rm\s+-rf\s+[\/\\]"
              @keydown.enter.prevent="addPattern"
            />
            <p v-if="newPatternError" class="mt-1 text-2xs text-bad">非法正则：{{ newPatternError }}</p>
          </div>
          <button class="btn shrink-0" @click="addPattern"><Plus :size="12" />添加</button>
        </div>
        <p class="text-2xs text-ink-500">
          <span class="mono">exec_start</span> 在执行前逐条匹配命令字符串，命中即拒绝执行。
        </p>
      </div>
    </section>

    <!-- Public diff review -->
    <section class="panel">
      <div class="panel-head">
        <h2 class="panel-title">
          <Globe :size="15" class="text-accent" />
          公网 Diff 审阅
        </h2>
        <span class="badge" :class="publicDiffReview ? 'badge-warn' : 'badge-ok'">
          {{ publicDiffReview ? '已开启公网审阅' : '仅本机可访问' }}
        </span>
      </div>
      <div class="divide-y divide-ink-800">
        <div class="flex items-start justify-between gap-3 px-4 py-3">
          <div class="min-w-0">
            <p class="text-xs font-medium text-ink-100">publicDiffReview · 允许公网访问审阅页</p>
            <p class="mt-0.5 text-2xs leading-relaxed text-ink-400">
              开启后 Gateway 3333 会额外放行 <span class="mono">/review/:token</span> 与
              <span class="mono">/api/review/:token*</span>（短时效 30 分钟快照）。其余管理接口永不暴露。
            </p>
          </div>
          <ToggleSwitch
            :value="publicDiffReview"
            on-label="已开启"
            off-label="已关闭"
            @change="
              (value) => {
                publicDiffReview = value;
                if (!value) allowReviewActions = false;
                markDirty();
              }
            "
          />
        </div>

        <div class="flex items-start justify-between gap-3 px-4 py-3" :class="!publicDiffReview ? 'opacity-50' : ''">
          <div class="min-w-0">
            <p class="text-xs font-medium text-ink-100">
              allowReviewActions · 允许公网页点 Commit / Rollback
            </p>
            <p class="mt-0.5 text-2xs leading-relaxed text-ink-400">
              开启后，公网执行 Commit / Rollback 必须在请求头携带
              <span class="mono">X-Hub-Master-Password</span>（主密码二次确认）。本机 3334 控制台不需要。
            </p>
          </div>
          <ToggleSwitch
            :value="allowReviewActions"
                      on-label="已开启"
            off-label="已关闭"
            @change="
              (value) => {
                if (!publicDiffReview && value) {
                  publicDiffReview = true;
                }
                allowReviewActions = value;
                markDirty();
              }
            "
          />
        </div>

        <p
          v-if="publicDiffReview"
          class="flex items-start gap-2 bg-warn/5 px-4 py-2 text-2xs leading-relaxed text-warn"
        >
          <TriangleAlert :size="12" class="mt-0.5 shrink-0" />
          公网审阅链接一旦泄露，任何持有链接的人都能看到对应的 Diff 内容。快照 30 分钟后自动过期；
          如需彻底收紧，请关闭本开关。
        </p>
      </div>
    </section>

    <div class="flex items-center justify-end gap-2">
      <button class="btn" :disabled="saving || !dirty" @click="reset">还原</button>
      <button class="btn btn-primary" :disabled="saving || !dirty" @click="save">
        <Save :size="13" />{{ saving ? '保存中…' : '保存安全策略' }}
      </button>
    </div>
  </div>
</template>