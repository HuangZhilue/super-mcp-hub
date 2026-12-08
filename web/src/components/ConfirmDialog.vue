<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { LockKeyhole, ShieldAlert, TriangleAlert } from 'lucide-vue-next';

const props = withDefaults(
  defineProps<{
    open: boolean;
    title?: string;
    description?: string;
    confirmLabel?: string;
    danger?: boolean;
    requirePassword?: boolean;
    requireText?: string;
    busy?: boolean;
  }>(),
  {
    title: '确认操作',
    description: '',
    confirmLabel: '确认',
    danger: true,
    requirePassword: false,
    requireText: '',
    busy: false,
  },
);

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'confirm', payload: { password?: string }): void;
}>();

const password = ref('');
const typed = ref('');

watch(
  () => props.open,
  (open) => {
    if (open) {
      password.value = '';
      typed.value = '';
    }
  },
);

const canConfirm = computed(
  () =>
    !props.busy &&
    (!props.requirePassword || password.value.length > 0) &&
    (!props.requireText || typed.value === props.requireText),
);

function close(): void {
  password.value = '';
  typed.value = '';
  emit('close');
}

function confirm(): void {
  if (!canConfirm.value) return;
  const value = password.value;
  password.value = '';
  typed.value = '';
  emit('confirm', props.requirePassword ? { password: value } : {});
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="fixed inset-0 z-40 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      @click.self="close"
    >
      <div class="panel w-full max-w-md overflow-hidden">
        <div class="panel-head">
          <h3 class="panel-title">
            <component
              :is="danger ? ShieldAlert : LockKeyhole"
              :size="16"
              :class="danger ? 'text-bad' : 'text-accent'"
            />
            {{ title }}
          </h3>
        </div>
        <div class="space-y-3 px-4 py-4">
          <p v-if="description" class="whitespace-pre-wrap text-xs leading-relaxed text-ink-300">
            {{ description }}
          </p>

          <slot />

                    <div v-if="requireText">
            <label class="label">请键入 <span class="mono text-warn">{{ requireText }}</span> 以确认</label>
            <input v-model="typed" class="input mono" :placeholder="requireText" autocomplete="off" />
          </div>

          <div v-if="requirePassword">
            <label class="label">HUB_MASTER_PASSWORD</label>
            <input
              v-model="password"
              type="password"
              class="input mono"
              placeholder="公网操作需要主密码二次确认"
              autocomplete="current-password"
            />
          </div>

          <p v-if="requirePassword" class="flex items-start gap-1.5 text-2xs text-warn">
            <TriangleAlert :size="12" class="mt-0.5 shrink-0" />
            主密码仅用于本次请求头的二次确认，不会写入配置，也不会被保存到浏览器。
          </p>
        </div>
        <div class="flex items-center justify-end gap-2 border-t border-ink-700 px-4 py-3">
          <button class="btn" :disabled="busy" @click="close">取消</button>
          <button
            class="btn"
            :class="danger ? 'btn-danger' : 'btn-primary'"
            :disabled="!canConfirm"
            @click="confirm"
          >
            {{ busy ? '处理中…' : confirmLabel }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

          <script lang="ts">
          export default { name: 'ConfirmDialog' };
          </script>