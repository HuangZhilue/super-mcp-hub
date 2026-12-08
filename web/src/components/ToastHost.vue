<script setup lang="ts">
import { CircleCheck, CircleX, Info, TriangleAlert, X } from 'lucide-vue-next';

import { dismissToast, hub } from '@/composables/useHub';

const iconFor = (kind: string) =>
  kind === 'ok' ? CircleCheck : kind === 'bad' ? CircleX : kind === 'warn' ? TriangleAlert : Info;

const toneFor = (kind: string): string =>
  kind === 'ok'
    ? 'border-ok/50 bg-ok/10 text-ok'
    : kind === 'bad'
      ? 'border-bad/50 bg-bad/10 text-bad'
      : kind === 'warn'
        ? 'border-warn/50 bg-warn/10 text-warn'
        : 'border-accent/50 bg-accent-dim text-accent';
</script>

<template>
  <div class="pointer-events-none fixed bottom-4 right-4 z-50 flex w-[min(420px,calc(100vw-2rem))] flex-col gap-2">
    <div
      v-for="toast in hub.state.toasts"
      :key="toast.id"
      class="pointer-events-auto flex items-start gap-2 rounded-md border px-3 py-2 text-xs shadow-panel backdrop-blur"
      :class="toneFor(toast.kind)"
    >
      <component :is="iconFor(toast.kind)" :size="14" class="mt-0.5 shrink-0" />
      <p class="flex-1 whitespace-pre-wrap break-words">{{ toast.text }}</p>
      <button class="shrink-0 opacity-60 hover:opacity-100" @click="dismissToast(toast.id)">
        <X :size="12" />
      </button>
    </div>
  </div>
</template>