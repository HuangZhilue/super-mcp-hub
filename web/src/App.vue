<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import {
  Activity,
  ChevronDown,
  LayoutDashboard,
  ListTree,
    Network,
  Radar,
  ScrollText,
  ShieldCheck,
  Users,
  Wrench,
  Zap,
} from 'lucide-vue-next';

import ConfirmDialog from '@/components/ConfirmDialog.vue';
import ToastHost from '@/components/ToastHost.vue';
import { describeError } from '@/api/client';
import { hub, pushToast } from '@/composables/useHub';

const route = useRoute();
const profileOpen = ref(false);
const revokeOpen = ref(false);
const revokeBusy = ref(false);
const revokeDcr = ref(true);

const nav = [
  { to: '/', label: '仪表盘', icon: LayoutDashboard },
  { to: '/discovery', label: '资产扫描', icon: Radar },
  { to: '/tools', label: '暴露矩阵', icon: ListTree },
  { to: '/profiles', label: '场景 Profile', icon: Users },
  { to: '/security', label: '安全策略', icon: ShieldCheck },
    { to: '/frpc', label: '内置 FRPC', icon: Network },
  { to: '/logs', label: '审计日志', icon: ScrollText },
];

/** The review route is a focused page: no nav, no admin chrome. */
const isReviewPage = computed(() => route.name === 'review');

const gatewayUp = computed(() => hub.state.status?.ports.gatewayStatus === 200);
const adminUp = computed(() => hub.state.status?.ports.adminStatus === 200);
const activeProfile = computed(() => hub.state.status?.activeProfile ?? '—');
const profiles = computed(() => hub.state.status?.profiles ?? []);
const codingMode = computed(() => hub.state.status?.codingMode ?? 'direct');
const exposeMode = computed(() => hub.state.status?.exposeMode ?? 'flat');
const busy = computed(() => hub.state.busy);

async function pickProfile(name: string): Promise<void> {
  profileOpen.value = false;
  if (name === activeProfile.value) return;
  await hub.activateProfile(name);
}

async function toggleExpose(): Promise<void> {
  await hub.setExposeMode(exposeMode.value === 'flat' ? 'meta' : 'flat');
}

async function toggleCoding(): Promise<void> {
  await hub.setCodingMode(codingMode.value === 'direct' ? 'handoff' : 'direct');
}

async function confirmRevoke(): Promise<void> {
  revokeBusy.value = true;
  try {
    await hub.revokeAll(revokeDcr.value);
    revokeOpen.value = false;
  } catch (error) {
    pushToast('bad', `紧急吊销失败：${describeError(error)}`);
  } finally {
    revokeBusy.value = false;
  }
}

onMounted(() => {
  void hub.init();
});
</script>

<template>
  <div v-if="isReviewPage" class="min-h-full">
    <router-view />
    <ToastHost />
  </div>

  <div v-else class="flex min-h-full flex-col">
    <!-- ================= Top bar ================= -->
    <header class="sticky top-0 z-30 border-b border-ink-700 bg-ink-900/95 backdrop-blur">
      <div class="flex min-h-14 flex-wrap items-center gap-2 px-3 py-2 sm:gap-3 sm:px-4">
        <!-- Brand -->
        <router-link to="/" class="flex shrink-0 items-center gap-2">
          <span class="flex h-7 w-7 items-center justify-center rounded-md bg-accent-dim text-accent">
            <Zap :size="16" />
          </span>
          <span class="text-sm font-semibold tracking-tight">
            Super MCP Hub
            <span class="ml-1 rounded border border-ink-600 px-1 py-0.5 text-2xs font-normal text-ink-400">
              Admin
            </span>
          </span>
        </router-link>

        <!-- Nav -->
        <nav class="ml-2 hidden items-center gap-0.5 2xl:flex">
          <router-link
            v-for="item in nav"
            :key="item.to"
            :to="item.to"
            class="flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors"
            :class="
              route.path === item.to
                ? 'bg-ink-800 text-ink-100'
                : 'text-ink-300 hover:bg-ink-800/70 hover:text-ink-100'
            "
          >
            <component :is="item.icon" :size="14" />
            {{ item.label }}
          </router-link>
        </nav>

        <div class="hidden flex-1 2xl:block" />

        <!-- Gateway status lamp -->
        <div
          class="hidden items-center gap-2 rounded-md border border-ink-700 bg-ink-850 px-2.5 py-1.5 2xl:flex"
          :title="`Gateway ${hub.state.status?.ports.gateway ?? 3333} 健康检查`"
        >
          <span class="relative flex h-2 w-2">
            <span
              class="absolute inline-flex h-full w-full rounded-full opacity-70"
              :class="gatewayUp ? 'animate-ping bg-ok' : 'bg-bad'"
            />
            <span class="relative inline-flex h-2 w-2 rounded-full" :class="gatewayUp ? 'bg-ok' : 'bg-bad'" />
          </span>
          <span class="text-2xs font-medium" :class="gatewayUp ? 'text-ok' : 'text-bad'">
            Gateway {{ hub.state.status?.ports.gateway ?? 3333 }}
            {{ gatewayUp ? '在线' : '离线' }}
          </span>
          <span class="h-3 w-px bg-ink-600" />
                    <span class="flex items-center gap-1 text-2xs" :class="adminUp ? 'text-ink-400' : 'text-bad'">
            <Activity :size="11" :class="adminUp ? 'text-ok' : 'text-bad'" />
            Admin {{ hub.state.status?.ports.admin ?? 3334 }}
                      {{ adminUp ? '' : '离线' }}
          </span>
        </div>

        <!-- Profile quick switch -->
        <div class="relative">
          <button
            class="btn min-h-9"
            :disabled="busy"
            :aria-expanded="profileOpen"
            @click="profileOpen = !profileOpen"
          >
            <Users :size="13" class="text-ink-400" />
            <span class="max-w-[9rem] truncate">{{ activeProfile }}</span>
            <ChevronDown :size="12" class="text-ink-400" />
          </button>
          <div
            v-if="profileOpen"
            class="absolute right-0 z-40 mt-1 w-64 overflow-hidden rounded-md border border-ink-700 bg-ink-850 shadow-panel"
          >
            <p class="border-b border-ink-700 px-3 py-2 text-2xs uppercase tracking-wider text-ink-400">
              切换场景 Profile（实时生效）
            </p>
            <button
              v-for="item in profiles"
              :key="item.name"
              class="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs hover:bg-ink-800"
              @click="pickProfile(item.name)"
            >
              <span class="min-w-0">
                <span class="block truncate font-medium text-ink-100">{{ item.name }}</span>
                <span class="block truncate text-2xs text-ink-400">{{ item.label }}</span>
              </span>
              <span class="flex shrink-0 items-center gap-1">
                <span
                  v-if="item.codingMode"
                  class="badge"
                  :class="item.codingMode === 'direct' ? 'badge-accent' : 'badge-violet'"
                >
                  {{ item.codingMode }}
                </span>
                <span v-if="item.name === activeProfile" class="badge badge-ok">当前</span>
              </span>
            </button>
            <p v-if="profiles.length === 0" class="px-3 py-3 text-2xs text-ink-400">暂无 Profile</p>
          </div>
        </div>

        <!-- Flat / Meta -->
        <div class="flex overflow-hidden rounded-md border border-ink-600">
          <button
            class="min-h-9 px-2.5 py-1.5 text-2xs font-medium transition-colors"
            :class="exposeMode === 'flat' ? 'bg-ink-700 text-ink-100' : 'text-ink-400 hover:text-ink-100'"
            :disabled="busy"
            @click="exposeMode !== 'flat' && toggleExpose()"
          >
            Flat
          </button>
          <button
            class="min-h-9 border-l border-ink-600 px-2.5 py-1.5 text-2xs font-medium transition-colors"
            :class="exposeMode === 'meta' ? 'bg-violet-dim text-violet' : 'text-ink-400 hover:text-ink-100'"
            :disabled="busy"
            @click="exposeMode !== 'meta' && toggleExpose()"
          >
            Meta
          </button>
        </div>

        <!-- Coding mode badge (one-click switch) -->
        <button
          class="badge min-h-9 px-2.5 py-1.5 text-2xs"
          :class="codingMode === 'direct' ? 'badge-accent' : 'badge-violet'"
          :title="
            codingMode === 'direct'
              ? '当前：Gemini 直接修改代码。点击切换为 GEMINI_TASK.md 双端接力。'
              : '当前：GEMINI_TASK.md 双端接力。点击切换为直接修改代码。'
          "
          :disabled="busy"
          @click="toggleCoding"
        >
          <Wrench :size="11" />
          {{ codingMode === 'direct' ? '直改代码' : '任务单接力' }}
        </button>

        <!-- Emergency revoke -->
        <button
          class="btn btn-danger min-h-9 px-2 sm:px-3"
          aria-label="紧急吊销全部 Gemini 授权"
          title="立即吊销全部 Gemini 授权 Token 与授权码"
          @click="revokeOpen = true"
        >
          <ShieldCheck :size="13" />
          <span class="hidden sm:inline">紧急吊销</span>
        </button>
      </div>

      <!-- Compact nav for small screens -->
      <nav class="flex items-center gap-0.5 overflow-x-auto border-t border-ink-800 px-2 py-1 2xl:hidden">
        <router-link
          v-for="item in nav"
          :key="item.to"
          :to="item.to"
          class="flex min-h-9 shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs"
          :class="route.path === item.to ? 'bg-ink-800 text-ink-100' : 'text-ink-300'"
        >
          <component :is="item.icon" :size="13" />
          {{ item.label }}
        </router-link>
      </nav>

      <p
        v-if="hub.state.error"
        class="border-t border-bad/30 bg-bad/10 px-4 py-1.5 text-2xs text-bad"
      >
        Admin API 连接异常：{{ hub.state.error }} —— 确认服务已在 127.0.0.1:3334 启动。
      </p>
    </header>

    <!-- ================= Page ================= -->
    <main class="mx-auto min-w-0 w-full max-w-[1600px] flex-1 px-3 py-3 sm:px-4 sm:py-4">
      <router-view />
    </main>

    <footer class="border-t border-ink-800 px-4 py-2 text-2xs text-ink-500">
      双端口隔离：管理控制台与 <span class="mono">/api/admin/*</span> 仅监听
      <span class="mono text-ink-400">127.0.0.1:{{ hub.state.status?.ports.admin ?? 3334 }}</span>
      ，永不对外映射；公网只暴露 Gateway
      <span class="mono text-ink-400">{{ hub.state.status?.ports.publicUrl ?? '—' }}</span>
    </footer>

    <ToastHost />

    <ConfirmDialog
      :open="revokeOpen"
      title="紧急吊销全部 Gemini 授权"
      description="立即清空 oauth_tokens 与 oauth_auth_codes，所有已签发的 access_token / refresh_token 立刻失效（Gemini 连接器将需要重新授权）。"
      confirm-label="确认吊销"
      :busy="revokeBusy"
      @close="revokeOpen = false"
      @confirm="confirmRevoke"
    >
          <label class="flex cursor-pointer items-start gap-2 rounded-md border border-ink-700 bg-ink-900 px-3 py-2">
            <input v-model="revokeDcr" type="checkbox" class="mt-0.5 accent-bad" />
            <span class="text-2xs leading-relaxed text-ink-300">
              同时清理全部 DCR 动态注册客户端
              <span class="block text-ink-500">下次 Gemini 连接时将重新走 <span class="mono">POST /oauth/register</span> 注册。</span>
            </span>
          </label>
    </ConfirmDialog>
  </div>
</template>