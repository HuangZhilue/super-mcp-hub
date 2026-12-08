<script setup lang="ts">
withDefaults(defineProps<{ value: boolean | null; onLabel?: string; offLabel?: string; size?: 'sm' | 'md' }>(), {
  onLabel: '开',
  offLabel: '关',
  size: 'md',
});

const emit = defineEmits<{ (e: 'change', value: boolean): void }>();
</script>

<template>
  <button
    type="button"
    role="switch"
    :aria-checked="value === true"
    class="group inline-flex items-center gap-2"
    @click="emit('change', !(value === true))"
  >
    <span
      class="relative inline-flex shrink-0 items-center rounded-full border transition-colors"
      :class="[
        size === 'sm' ? 'h-4 w-7' : 'h-5 w-9',
        value === true
          ? 'border-ok/60 bg-ok/25'
          : 'border-ink-600 bg-ink-800 group-hover:border-ink-500',
      ]"
    >
      <span
        class="absolute rounded-full transition-all"
        :class="[
          size === 'sm' ? 'h-2.5 w-2.5' : 'h-3.5 w-3.5',
          value === true ? 'left-[calc(100%-2px)] -translate-x-full bg-ok' : 'left-0.5 bg-ink-400',
        ]"
      />
    </span>
    <span class="text-2xs" :class="value === true ? 'text-ok' : 'text-ink-400'">
      {{ value === true ? onLabel : offLabel }}
    </span>
  </button>
</template>