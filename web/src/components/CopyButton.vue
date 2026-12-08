<script setup lang="ts">
import { Check, Copy } from 'lucide-vue-next';
import { ref } from 'vue';

const props = withDefaults(defineProps<{ value: string; label?: string; compact?: boolean }>(), {
  label: '复制',
  compact: false,
});

const copied = ref(false);

async function copy(): Promise<void> {
  try {
    await navigator.clipboard.writeText(props.value);
  } catch {
    // Fallback for non-secure contexts (http://127.0.0.1 is treated as secure,
    // but a LAN IP host is not).
    const area = document.createElement('textarea');
    area.value = props.value;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    document.body.removeChild(area);
  }
  copied.value = true;
  window.setTimeout(() => {
    copied.value = false;
  }, 1_500);
}
</script>

<template>
  <button type="button" class="btn btn-xs shrink-0" :title="`复制 ${value}`" @click="copy">
    <component :is="copied ? Check : Copy" :size="12" :class="copied ? 'text-ok' : ''" />
    <span v-if="!compact">{{ copied ? '已复制' : label }}</span>
  </button>
</template>