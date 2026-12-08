<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { html as diffToHtml } from 'diff2html';
import {
  ArrowLeft,
  Columns2,
  FileDiff,
  GitCommitHorizontal,
  RotateCcw,
  ShieldAlert,
  Timer,
  TriangleAlert,
} from 'lucide-vue-next';

import { api, describeError, type ReviewDetail } from '@/api/client';
import { pushToast } from '@/composables/useHub';
import { hub } from '@/composables/useHub';

const route = useRoute();
const router = useRouter();

const token = computed(() => String(route.params.token ?? ''));
const review = ref<ReviewDetail | null>(null);
const loading = ref(true);
const error = ref<string | null>(null);
const committing = ref(false);
const rollingBack = ref(false);

const message = ref('');
const viewMode = ref<'side-by-side' | 'line-by-line'>('side-by-side');
const narrow = ref(false);

const confirmOpen = ref(false);
const confirmKind = ref<'commit' | 'rollback'>('commit');
const password = ref('');
const confirmError = ref<string | null>(null);

/** Loopback console requests are trusted; anything else must re-confirm. */
const isLoopback = computed(() => {
  const host = window.location.hostname;
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
});

/**
 * Public Gateway access requires the master-password re-confirmation
 * (`allowReviewActions` + `publicDiffReview`); the loopback Admin console does not.
 */
const needsPassword = computed(
  () => !isLoopback.value && hub.state.publicDiffReview === true && hub.state.allowReviewActions === true,
);

const renderedDiff = computed(() => {
  const text = review.value?.diffText ?? '';
  if (text.trim() === '') {
    return '<p class="px-3 py-6 text-center text-xs text-ink-500">该快照没有可显示的 Diff 内容。</p>';
  }
  try {
    return diffToHtml(text, {
      outputFormat: viewMode.value,
      drawFileList: false,
      matching: 'lines',
      diffStyle: 'word',
      colorScheme: 'dark',
      renderNothingWhenEmpty: true,
    });
  } catch (err) {
    const safeErr = String(err)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    return `<pre class="px-3 py-3 text-xs text-bad">Diff 渲染失败：${safeErr}</pre>`;
  }
});

const remaining = computed(() => {
  if (!review.value) return '—';
  if (review.value.expired) return '已过期';
  const minutes = Math.max(0, Math.round((review.value.expiresAt - Date.now()) / 60000));
  return `${minutes} 分钟后过期`;
});

const canAct = computed(() => {
  const value = review.value;
  if (!value || value.expired) return false;
  return value.canCommit || value.canRollback;
});

const isCommitted = computed(() => Boolean(review.value?.committedAt));
const isRolledBack = computed(() => Boolean(review.value?.rolledBackAt));

const defaultMessage = computed(() => {
  const file = review.value?.filePath ?? review.value?.repoPath ?? 'changes';
  const name = file.split(/[\\/]/).pop() ?? 'changes';
  return `chore(review): apply changes to ${name}`;
});

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    review.value = await api.getReview(token.value);
    if (!message.value) message.value = defaultMessage.value;
    // Keep the security flags in sync so a public page knows to ask for the password.
    await hub.refreshSecurityFlags();
  } catch (err) {
    error.value = describeError(err);
  } finally {
    loading.value = false;
  }
}

function requestAction(kind: 'commit' | 'rollback'): void {
  confirmKind.value = kind;
  password.value = '';
  confirmError.value = null;
  if (needsPassword.value) {
    confirmOpen.value = true;
    return;
  }
  void execute(kind);
}

async function execute(kind: 'commit' | 'rollback', masterPassword?: string): Promise<void> {
  if (kind === 'commit') committing.value = true;
  else rollingBack.value = true;
  try {
    if (kind === 'commit') {
      const result = await api.commitReview(token.value, message.value.trim(), masterPassword);
      pushToast('ok', `提交成功：${result.commit.sha.slice(0, 10)} @ ${result.commit.branch}`);
    } else {
      const result = await api.rollbackReview(token.value, masterPassword);
      pushToast('ok', `已回滚到修改前快照：${result.restored}`);
    }
    confirmOpen.value = false;
    await load();
  } catch (err) {
    const text = describeError(err);
    if (confirmOpen.value) confirmError.value = text;
    else pushToast('bad', `${kind === 'commit' ? '提交' : '回滚'}失败：${text}`);
  } finally {
    committing.value = false;
    rollingBack.value = false;
  }
}

function confirmWithPassword(): void {
  if (password.value === '') {
    confirmError.value = '公网操作必须输入 HUB_MASTER_PASSWORD。';
    return;
  }
  void execute(confirmKind.value, password.value);
}

function formatTime(ts: number | null): string {
  return ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '—';
}

function updateViewport(): void {
  narrow.value = window.innerWidth < 900;
  if (narrow.value) viewMode.value = 'line-by-line';
}

watch(token, () => {
  message.value = '';
  void load();
});

onMounted(async () => {
  updateViewport();
  window.addEventListener('resize', updateViewport);
  await load();
});

onUnmounted(() => {
  window.removeEventListener('resize', updateViewport);
});
</script>

<template>
  <div class="min-h-full bg-ink-950">
    <header class="sticky top-0 z-20 border-b border-ink-700 bg-ink-900/95 backdrop-blur">
      <div class="mx-auto flex max-w-[1600px] flex-wrap items-center gap-3 px-4 py-2.5">
        <button class="btn btn-ghost btn-xs" @click="router.push('/')">
          <ArrowLeft :size="12" />返回控制台
        </button>
        <div class="flex items-center gap-2">
          <FileDiff :size="16" class="text-accent" />
          <h1 class="text-sm font-semibold tracking-tight">Diff 审阅</h1>
          <span v-if="review" class="badge" :class="review.source === 'git_diff' ? 'badge-accent' : 'badge-violet'">
            {{ review.source }}
          </span>
          <span v-if="review" class="badge" :class="review.expired ? 'badge-bad' : 'badge-ok'">
            <Timer :size="10" />{{ remaining }}
          </span>
          <span v-if="isCommitted" class="badge badge-ok">已提交</span>
          <span v-if="isRolledBack" class="badge badge-warn">已回滚</span>
        </div>

        <div class="ml-auto flex flex-wrap items-center gap-2">
          <div class="flex overflow-hidden rounded-md border border-ink-600">
            <button
              class="px-2.5 py-1.5 text-2xs font-medium transition-colors"
              :class="viewMode === 'side-by-side' ? 'bg-ink-700 text-ink-100' : 'text-ink-400'"
              :disabled="narrow"
              :title="narrow ? '窄屏自动切换统一视图' : '左右分栏'"
              @click="viewMode = 'side-by-side'"
            >
              <Columns2 :size="11" class="mr-1 inline" />左右分栏
            </button>
            <button
              class="border-l border-ink-600 px-2.5 py-1.5 text-2xs font-medium transition-colors"
              :class="viewMode === 'line-by-line' ? 'bg-ink-700 text-ink-100' : 'text-ink-400'"
              @click="viewMode = 'line-by-line'"
            >
              统一视图
            </button>
          </div>
          <span class="mono text-2xs text-ink-500">{{ token.slice(0, 10) }}…</span>
        </div>
      </div>
    </header>

    <main class="mx-auto max-w-[1600px] px-4 py-3">
      <p v-if="error" class="mb-3 rounded-md border border-bad/40 bg-bad/10 px-3 py-2 text-xs text-bad">
        {{ error }}
      </p>

      <p v-if="loading && !review" class="px-3 py-10 text-center text-xs text-ink-400">正在读取审阅快照…</p>

      <template v-else-if="review">
        <!-- Meta -->
        <section class="panel mb-3">
          <div class="grid gap-x-6 gap-y-1.5 px-4 py-3 text-2xs sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <span class="text-ink-500">文件：</span>
              <span class="mono text-ink-200">{{ review.filePath ?? '—' }}</span>
            </div>
            <div>
              <span class="text-ink-500">仓库：</span>
              <span class="mono text-ink-200">{{ review.repoPath ?? '—' }}</span>
            </div>
            <div>
              <span class="text-ink-500">基线提交：</span>
              <span class="mono text-ink-200">{{ review.baseRef?.slice(0, 12) ?? review.headRef?.slice(0, 12) ?? '—' }}</span>
            </div>
            <div>
              <span class="text-ink-500">可回滚：</span>
              <span :class="review.canRollback ? 'text-ok' : 'text-ink-400'">
                {{ review.canRollback ? '是' : '否' }}
              </span>
            </div>
            <div>
              <span class="text-ink-500">创建时间：</span>
              <span class="text-ink-200">{{ formatTime(review.createdAt) }}</span>
            </div>
            <div>
              <span class="text-ink-500">过期时间：</span>
              <span class="text-ink-200">{{ formatTime(review.expiresAt) }}</span>
            </div>
            <div>
              <span class="text-ink-500">提交时间：</span>
              <span class="text-ink-200">{{ formatTime(review.committedAt) }}</span>
            </div>
            <div>
              <span class="text-ink-500">回滚时间：</span>
              <span class="text-ink-200">{{ formatTime(review.rolledBackAt) }}</span>
            </div>
          </div>
        </section>

        <!-- Expired / committed notices -->
        <p
          v-if="review.expired"
          class="mb-3 flex items-start gap-2 rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn"
        >
          <Timer :size="13" class="mt-0.5 shrink-0" />
          该审阅快照已过期（默认 30 分钟），无法再提交或回滚。请重新执行工具以生成新的审阅链接。
        </p>
        <p
          v-if="isCommitted"
          class="mb-3 flex items-start gap-2 rounded-md border border-ok/40 bg-ok/10 px-3 py-2 text-xs text-ok"
        >
          <GitCommitHorizontal :size="13" class="mt-0.5 shrink-0" />
          该快照已提交为 Git commit，不可重复提交。
        </p>
        <p
          v-if="isRolledBack"
          class="mb-3 flex items-start gap-2 rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn"
        >
          <RotateCcw :size="13" class="mt-0.5 shrink-0" />
          该快照已回滚到修改前状态，不可再提交。
        </p>

        <!-- Diff -->
        <section class="panel overflow-hidden">
          <div class="panel-head">
            <h2 class="panel-title">
              <FileDiff :size="15" class="text-accent" />
              变更内容
            </h2>
            <span class="text-2xs text-ink-500">{{ viewMode === 'side-by-side' ? '左右分栏' : '统一视图' }}</span>
          </div>
          <div class="diff-container overflow-auto p-2" v-html="renderedDiff" />
        </section>

        <!-- Actions -->
        <section class="panel mt-3">
          <div class="panel-head">
            <h2 class="panel-title">
              <GitCommitHorizontal :size="15" class="text-ok" />
              提交 / 回滚
            </h2>
            <span v-if="needsPassword" class="badge badge-warn">
              <ShieldAlert :size="10" />公网操作需主密码
            </span>
            <span v-else class="badge badge-ok">本机控制台免密</span>
          </div>
          <div class="space-y-3 px-4 py-3">
            <div>
              <label class="label">Commit Message</label>
              <input
                v-model="message"
                class="input mono"
                :disabled="!canAct || committing"
                :placeholder="defaultMessage"
                maxlength="500"
              />
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <button
                class="btn btn-primary"
                :disabled="!review.canCommit || committing || rollingBack"
                @click="requestAction('commit')"
              >
                <GitCommitHorizontal :size="13" />
                {{ committing ? '提交中…' : '填写 Commit Message 并提交' }}
              </button>
              <button
                class="btn btn-danger"
                :disabled="!review.canRollback || committing || rollingBack"
                @click="requestAction('rollback')"
              >
                <RotateCcw :size="13" />
                {{ rollingBack ? '回滚中…' : '一键回滚到修改前快照' }}
              </button>
              <span v-if="!canAct" class="text-2xs text-ink-500">
                当前快照不可执行操作（已过期 / 已提交 / 已回滚）。
              </span>
            </div>
            <p class="flex items-start gap-1.5 text-2xs text-ink-500">
              <TriangleAlert :size="11" class="mt-0.5 shrink-0" />
              Commit 会硬拦截受保护分支（<span class="mono">main</span>/<span class="mono">master</span>）；
              Rollback 会将文件恢复到生成快照前的精确内容。
            </p>
          </div>
        </section>
      </template>
    </main>

    <!-- Password confirmation -->
    <Teleport to="body">
      <div
        v-if="confirmOpen"
        class="fixed inset-0 z-40 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
        @click.self="confirmOpen = false"
      >
        <div class="panel w-full max-w-sm overflow-hidden">
          <div class="panel-head">
            <h3 class="panel-title">
              <ShieldAlert :size="16" class="text-warn" />
              公网操作二次验证
            </h3>
          </div>
          <div class="space-y-2 px-4 py-4">
            <p class="text-2xs text-ink-300">
              你正在通过公网审阅页执行
              <b class="text-ink-100">{{ confirmKind === 'commit' ? '提交' : '回滚' }}</b>
              。请输入 <span class="mono">HUB_MASTER_PASSWORD</span> 完成二次确认。
            </p>
            <input
              v-model="password"
              type="password"
              class="input mono"
              placeholder="主密码"
              autocomplete="current-password"
              @keydown.enter.prevent="confirmWithPassword"
            />
            <p v-if="confirmError" class="text-2xs text-bad">{{ confirmError }}</p>
          </div>
          <div class="flex items-center justify-end gap-2 border-t border-ink-700 px-4 py-3">
            <button class="btn" :disabled="committing || rollingBack" @click="confirmOpen = false">
              取消
            </button>
            <button
              class="btn"
              :class="confirmKind === 'commit' ? 'btn-primary' : 'btn-danger'"
              :disabled="committing || rollingBack"
              @click="confirmWithPassword"
            >
              {{ committing || rollingBack ? '处理中…' : '确认执行' }}
            </button>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>