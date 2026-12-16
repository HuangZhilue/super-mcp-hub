<script setup lang="ts">
import { CircleCheck, CircleX, Loader2, TriangleAlert } from 'lucide-vue-next';

withDefaults(
  defineProps<{
    status: 'pass' | 'warn' | 'fail' | 'running';
    size?: number;
    showText?: boolean;
  }>(),
  { size: 14, showText: false },
);

const iconFor = (status: string) =>
  status === 'pass'
    ? CircleCheck
    : status === 'warn'
      ? TriangleAlert
      : status === 'running'
        ? Loader2
        : CircleX;

const toneFor = (status: string): string =>
  status === 'pass'
    ? 'text-ok'
    : status === 'warn'
      ? 'text-warn'
      : status === 'running'
        ? 'text-sky-400'
        : 'text-bad';

const textFor = (status: string): string =>
  status === 'pass' ? '通过' : status === 'warn' ? '警告' : status === 'running' ? '执行中' : '失败';
</script>

<template>
  <span class="inline-flex items-center gap-1" :class="toneFor(status)">
    <component :is="iconFor(status)" :size="size" :class="status === 'running' ? 'animate-spin' : ''" />
    <span v-if="showText" class="text-2xs font-medium">{{ textFor(status) }}</span>
  </span>
</template>