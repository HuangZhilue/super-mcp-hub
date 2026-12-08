/**
 * Global console state: status lamps, active profile, coding/expose mode.
 *
 * A single shared reactive store keeps the header, dashboard and every view in
 * sync — changing the profile from the header immediately updates the exposure
 * matrix, and the Gateway picks the change up on the next `tools/list` because
 * the backend always reads the live config.
 */
import { computed, reactive, readonly } from 'vue';

import { api, describeError, type StatusResponse } from '@/api/client';

export interface Toast {
  id: number;
  kind: 'ok' | 'warn' | 'bad' | 'info';
  text: string;
}

interface State {
  status: StatusResponse | null;
  loading: boolean;
  error: string | null;
  busy: boolean;
  toasts: Toast[];
  /** Public diff review flag drives the password prompt on the review page. */
  publicDiffReview: boolean;
  allowReviewActions: boolean;
  lastRefreshAt: number;
}

const state = reactive<State>({
  status: null,
  loading: false,
  error: null,
  busy: false,
  toasts: [],
  publicDiffReview: false,
  allowReviewActions: false,
  lastRefreshAt: 0,
});

let toastSeq = 0;
let pollTimer: ReturnType<typeof setInterval> | null = null;

export function pushToast(kind: Toast['kind'], text: string, ttlMs = 6_000): void {
  const id = ++toastSeq;
  state.toasts.push({ id, kind, text });
  window.setTimeout(() => {
    const index = state.toasts.findIndex((item) => item.id === id);
    if (index >= 0) state.toasts.splice(index, 1);
  }, ttlMs);
}

export function dismissToast(id: number): void {
  const index = state.toasts.findIndex((item) => item.id === id);
  if (index >= 0) state.toasts.splice(index, 1);
}

async function refreshStatus(): Promise<void> {
  try {
    state.status = await api.status();
    state.error = null;
    state.lastRefreshAt = Date.now();
  } catch (error) {
    state.error = describeError(error);
  }
}

async function loadSecurityFlags(): Promise<void> {
  try {
    const { config } = await api.getConfig();
    state.publicDiffReview = config.publicDiffReview;
    state.allowReviewActions = config.allowReviewActions;
  } catch {
    // A failed config read must never break the console shell.
  }
}

export const hub = {
  state: readonly(state),

  get status(): StatusResponse | null {
    return state.status;
  },

  gatewayUp: computed(() => state.status?.ports.gatewayStatus === 200),
  adminUp: computed(() => state.status?.ports.adminStatus === 200),
  effectiveCodingMode: computed(() => state.status?.effectiveCodingMode ?? 'direct'),
  activeProfile: computed(() => state.status?.activeProfile ?? ''),
  exposeMode: computed(() => state.status?.exposeMode ?? 'flat'),

  async init(): Promise<void> {
    state.loading = true;
    await Promise.all([refreshStatus(), loadSecurityFlags()]);
    state.loading = false;
    if (pollTimer === null) {
      pollTimer = setInterval(() => {
        void refreshStatus();
      }, 15_000);
    }
  },

  dispose(): void {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  },

  refresh: refreshStatus,
  refreshSecurityFlags: loadSecurityFlags,

  async activateProfile(name: string): Promise<boolean> {
    state.busy = true;
    try {
      await api.activateProfile(name);
      await refreshStatus();
      pushToast('ok', `已切换到 Profile：${name}`);
      return true;
    } catch (error) {
      pushToast('bad', `切换 Profile 失败：${describeError(error)}`);
      return false;
    } finally {
      state.busy = false;
    }
  },

  async setExposeMode(mode: 'flat' | 'meta'): Promise<boolean> {
    state.busy = true;
    try {
      await api.setExposeMode(mode);
      await refreshStatus();
      pushToast('ok', mode === 'meta' ? '已切换到 Meta 模式（3 个元工具）' : '已切换到 Flat 扁平模式');
      return true;
    } catch (error) {
      pushToast('bad', `切换暴露模式失败：${describeError(error)}`);
      return false;
    } finally {
      state.busy = false;
    }
  },

  /** Global coding mode is written through the security endpoint. */
  async setCodingMode(mode: 'direct' | 'handoff'): Promise<boolean> {
    state.busy = true;
    try {
      await api.updateSecurity({ codingMode: mode });
      await refreshStatus();
      pushToast(
        'ok',
        mode === 'direct' ? '已切换到「Gemini 直接修改代码」' : '已切换到「GEMINI_TASK.md 双端接力」',
      );
      return true;
    } catch (error) {
      pushToast('bad', `切换协作模式失败：${describeError(error)}`);
      return false;
    } finally {
      state.busy = false;
    }
  },

  async revokeAll(clearDcrClients: boolean): Promise<void> {
    const result = await api.revokeAll(clearDcrClients);
    await refreshStatus();
    pushToast(
      'warn',
      `已吊销 ${result.revokedTokens} 个 Token / 清理 ${result.deletedAuthCodes} 个授权码${
        clearDcrClients ? ` / 删除 ${result.deletedDcrClients} 个 DCR 客户端` : ''
      }`,
    );
  },
};

export function useHub(): typeof hub {
  return hub;
}