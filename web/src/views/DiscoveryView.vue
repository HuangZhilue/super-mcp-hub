<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  CircleCheck,
  Download,
  FolderOpen,
  FolderTree,
  Info,
  Link2,
  Radar,
  Server,
  Sparkles,
  TriangleAlert,
  Upload,
  X,
} from 'lucide-vue-next';

import {
  api,
  describeError,
  type DiscoveredMcp,
  type DiscoveredSkill,
  type DiscoveryResult,
  type ImportResult,
} from '@/api/client';
import { pushToast } from '@/composables/useHub';

type TabKey =
  | 'shared-agents'
  | 'antigravity'
  | 'vscode'
  | 'copilot'
  | 'hermes'
  | 'claude'
  | 'cursor'
  | 'custom';

const TABS: Array<{ key: TabKey; label: string; apps: string[] }> = [
  { key: 'shared-agents', label: '全局共享 (.agents)', apps: ['shared-agents'] },
  { key: 'antigravity', label: 'Antigravity', apps: ['antigravity'] },
  { key: 'vscode', label: 'VS Code', apps: ['vscode'] },
  { key: 'copilot', label: 'Copilot CLI', apps: ['copilot'] },
  { key: 'hermes', label: 'Hermes Agent', apps: ['hermes'] },
  { key: 'claude', label: 'Claude', apps: ['claude'] },
  { key: 'cursor', label: 'Cursor', apps: ['cursor'] },
  { key: 'custom', label: '自定义', apps: ['custom'] },
];

const APP_LABELS: Record<string, string> = {
  'shared-agents': '全局共享 (.agents)',
  antigravity: 'Antigravity',
  vscode: 'VS Code',
  copilot: 'Copilot',
  hermes: 'Hermes',
  claude: 'Claude',
  cursor: 'Cursor',
  custom: '自定义',
};

function formatSharedApp(app: string): string {
  return APP_LABELS[app] ?? app;
}

const result = ref<DiscoveryResult | null>(null);
const scanning = ref(false);
const importing = ref(false);
const error = ref<string | null>(null);
const activeTab = ref<TabKey>('shared-agents');
const selectedMcps = ref<Set<string>>(new Set());
const selectedSkills = ref<Set<string>>(new Set());
const placeholders = ref<Record<string, string>>({});
const allowUnresolved = ref(false);
const overwrite = ref(false);
const lastImport = ref<ImportResult | null>(null);
const scanDirs = ref<string[]>([]);
const loadingScanDirs = ref(true);
const savingScanDirs = ref(false);
const pickingScanDir = ref(false);
const scanSettingsOpen = ref(false);

async function loadScanDirs(): Promise<void> {
  loadingScanDirs.value = true;
  try {
    const { config } = await api.getConfig();
    scanDirs.value = [...(config.customScanPaths?.scanDirs ?? [])];
  } catch (err) {
    error.value = describeError(err);
  } finally {
    loadingScanDirs.value = false;
  }
}

async function saveScanDirs(next: string[]): Promise<void> {
  savingScanDirs.value = true;
  try {
    const { customScanPaths } = await api.updateScanDirectories(next);
    scanDirs.value = [...(customScanPaths?.scanDirs ?? [])];
    pushToast('ok', '自定义扫描文件夹已保存');
  } catch (err) {
    pushToast('bad', `保存扫描文件夹失败：${describeError(err)}`);
  } finally {
    savingScanDirs.value = false;
  }
}

async function addScanDir(): Promise<void> {
  pickingScanDir.value = true;
  try {
    const { path } = await api.pickScanDirectory();
    if (!path) return;
    if (scanDirs.value.includes(path)) {
      pushToast('warn', '该文件夹已在扫描列表中。');
      return;
    }
    await saveScanDirs([...scanDirs.value, path]);
  } catch (err) {
    pushToast('bad', `选择扫描文件夹失败：${describeError(err)}`);
  } finally {
    pickingScanDir.value = false;
  }
}

async function removeScanDir(path: string): Promise<void> {
  await saveScanDirs(scanDirs.value.filter((dir) => dir !== path));
}

const mcpsForTab = computed<DiscoveredMcp[]>(() => {
  const apps = TABS.find((tab) => tab.key === activeTab.value)?.apps ?? [];
  return (result.value?.mcps ?? []).filter((item) => apps.includes(item.sourceApp));
});

const skillsForTab = computed<DiscoveredSkill[]>(() => {
  const apps = TABS.find((tab) => tab.key === activeTab.value)?.apps ?? [];
  return (result.value?.skills ?? []).filter((item) => apps.includes(item.sourceApp));
});

function countFor(apps: string[]): { mcps: number; skills: number } {
  const mcps = result.value?.mcps ?? [];
  const skills = result.value?.skills ?? [];
  return {
    mcps: mcps.filter((item) => apps.includes(item.sourceApp)).length,
    skills: skills.filter((item) => apps.includes(item.sourceApp)).length,
  };
}

/** Every `${input:key}` placeholder found across the current selection. */
const pendingPlaceholderKeys = computed(() => {
  const keys = new Map<string, { raw: string; type: string; key: string }>();
  for (const mcp of result.value?.mcps ?? []) {
    if (!selectedMcps.value.has(mcp.id)) continue;
    for (const placeholder of mcp.placeholders) {
      if (!keys.has(placeholder.raw)) {
        keys.set(placeholder.raw, { raw: placeholder.raw, type: placeholder.type, key: placeholder.key });
      }
    }
  }
  return [...keys.values()];
});

const unresolvedSelected = computed(() =>
  pendingPlaceholderKeys.value.filter((item) => {
    if (item.type === 'input') return !(placeholders.value[item.key] ?? '').trim();
    return false;
  }),
);

const selectableCount = computed(
  () =>
    (result.value?.mcps ?? []).filter((item) => !item.alreadyImported && !item.parseError).length +
    (result.value?.skills ?? []).filter((item) => !item.alreadyImported && !item.parseError).length,
);

function toggleMcp(id: string): void {
  const next = new Set(selectedMcps.value);
  next.has(id) ? next.delete(id) : next.add(id);
  selectedMcps.value = next;
}

function toggleSkill(id: string): void {
  const next = new Set(selectedSkills.value);
  next.has(id) ? next.delete(id) : next.add(id);
  selectedSkills.value = next;
}

function selectAllInTab(): void {
  const nextMcps = new Set(selectedMcps.value);
  for (const item of mcpsForTab.value) {
    if (!item.alreadyImported && !item.parseError) nextMcps.add(item.id);
  }
  const nextSkills = new Set(selectedSkills.value);
  for (const item of skillsForTab.value) {
    if (!item.alreadyImported && !item.parseError) nextSkills.add(item.id);
  }
  selectedMcps.value = nextMcps;
  selectedSkills.value = nextSkills;
}

function clearSelection(): void {
  selectedMcps.value = new Set();
  selectedSkills.value = new Set();
}

async function runScan(): Promise<void> {
  scanning.value = true;
  error.value = null;
  try {
    result.value = await api.scan();
    clearSelection();
    lastImport.value = null;
    pushToast(
      'ok',
      `扫描完成：发现 ${result.value.mcps.length} 个 MCP、${result.value.skills.length} 个 Skill / 规则`,
    );
  } catch (err) {
    error.value = describeError(err);
    pushToast('bad', `扫描失败：${error.value}`);
  } finally {
    scanning.value = false;
  }
}

async function runImport(): Promise<void> {
  if (!result.value) return;
  const mcps = [...selectedMcps.value]
    .map((id) => result.value!.mcps.find((item) => item.id === id))
    .filter((item): item is DiscoveredMcp => item !== undefined);
  const skills = [...selectedSkills.value]
    .map((id) => result.value!.skills.find((item) => item.id === id))
    .filter((item): item is DiscoveredSkill => item !== undefined);

  if (mcps.length === 0 && skills.length === 0) {
    pushToast('warn', '请先勾选要导入的条目。');
    return;
  }
  if (unresolvedSelected.value.length > 0 && !allowUnresolved.value) {
    pushToast('warn', `还有 ${unresolvedSelected.value.length} 个占位符未填值，或勾选「允许保留未解析占位符」。`);
    return;
  }

  importing.value = true;
  try {
    const report = await api.importItems({
      mcps,
      skills,
      placeholders: Object.fromEntries(
        Object.entries(placeholders.value).filter(([, value]) => value.trim() !== ''),
      ),
      allowUnresolvedPlaceholders: allowUnresolved.value,
      overwrite: overwrite.value,
    });
    lastImport.value = report;
    // Refresh the discovery result so `alreadyImported` reflects reality.
    result.value = await api.scan();
    clearSelection();
    pushToast(
      report.skipped.length === 0 ? 'ok' : 'warn',
      `导入完成：MCP ${report.importedMcps.length} 个、Skill ${report.importedSkills.length} 个${
        report.skipped.length ? `，跳过 ${report.skipped.length} 个` : ''
      }`,
    );
  } catch (err) {
    pushToast('bad', `导入失败：${describeError(err)}`);
  } finally {
    importing.value = false;
  }
}

const sourceStatusTone = (status: string): string =>
  status === 'parsed' ? 'text-ok' : status === 'missing' ? 'text-ink-500' : 'text-warn';

onMounted(loadScanDirs);
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h1 class="text-base font-semibold tracking-tight">本地资产扫描</h1>
        <p class="text-2xs text-ink-400">
          严格只读扫描已检测到的工具路径与自定义文件夹中的 MCP、Skills 和规则文档；可添加非默认位置，不会修改原工具配置。
        </p>
      </div>
      <div class="flex items-center gap-2">
        <button
          class="btn"
          :aria-expanded="scanSettingsOpen"
          @click="scanSettingsOpen = !scanSettingsOpen"
        >
          <FolderOpen :size="13" />
          配置扫描路径
          <span class="rounded-full bg-ink-800 px-1.5 py-0.5 text-2xs tabular-nums text-ink-300">
            {{ scanDirs.length }}
          </span>
        </button>
        <button class="btn" :disabled="scanning || importing" @click="runScan">
          <Radar :size="13" :class="scanning ? 'animate-spin' : ''" />
          {{ scanning ? '扫描中…' : '一键扫描' }}
        </button>
        <button
          class="btn btn-primary"
          :disabled="importing || selectedMcps.size + selectedSkills.size === 0"
          @click="runImport"
        >
          <Download :size="13" />
          {{ importing ? '导入中…' : `导入所选 (${selectedMcps.size + selectedSkills.size})` }}
        </button>
      </div>
    </div>

    <p v-if="error" class="rounded-md border border-bad/40 bg-bad/10 px-3 py-2 text-xs text-bad">
      {{ error }}
    </p>

    <section v-if="scanSettingsOpen" class="panel">
      <div class="panel-head">
        <h2 class="panel-title">
          <FolderTree :size="15" class="text-accent" />
          自定义扫描文件夹
        </h2>
        <span class="badge badge-idle">{{ scanDirs.length }}</span>
      </div>
      <div class="space-y-2 px-4 py-3">
        <p class="text-2xs leading-relaxed text-ink-400">
          默认工具路径会继续扫描。若配置迁移到其他位置，可添加对应文件夹；系统会在其中查找常见 MCP 配置文件及 Skills/Markdown 文档。
        </p>
        <details class="rounded-md border border-ink-700 bg-ink-900 px-3 py-2">
          <summary class="cursor-pointer text-2xs font-medium text-ink-200">
            默认扫描路径在哪里？
          </summary>
          <ul class="mt-2 space-y-1.5 border-t border-ink-700 pt-2 text-2xs leading-relaxed text-ink-400">
            <li>
              <span class="font-medium text-ink-200">全局共享：</span>
              <code class="mono">%USERPROFILE%\.agents\</code>（MCP、plugins、skills、rules）
            </li>
            <li>
              <span class="font-medium text-ink-200">Antigravity：</span>
              <code class="mono">%USERPROFILE%\.gemini\config\</code>、
              <code class="mono">%USERPROFILE%\.gemini\antigravity\</code>；工作区
              <code class="mono">.agents\</code>
            </li>
            <li>
              <span class="font-medium text-ink-200">VS Code / Copilot：</span>
              <code class="mono">%APPDATA%\Code\User\</code>、
              <code class="mono">%APPDATA%\Code - Insiders\User\</code>、
              <code class="mono">%USERPROFILE%\.copilot\</code>；工作区
              <code class="mono">.vscode\</code>、<code class="mono">.mcp.json</code>、<code class="mono">.github\</code>
            </li>
            <li>
              <span class="font-medium text-ink-200">Hermes：</span>
              <code class="mono">%LOCALAPPDATA%\hermes\</code>、
              <code class="mono">%USERPROFILE%\.hermes\</code>
            </li>
            <li>
              <span class="font-medium text-ink-200">Claude / Cursor：</span>
              <code class="mono">%APPDATA%\Claude\</code>、
              <code class="mono">%USERPROFILE%\.claude.json</code>、
              <code class="mono">%USERPROFILE%\.claude\</code>、
              <code class="mono">%USERPROFILE%\.cursor\</code>；工作区
              <code class="mono">.cursor\</code>、<code class="mono">CLAUDE.md</code>
            </li>
          </ul>
          <p class="mt-2 text-2xs text-ink-500">
            工作区路径指当前配置的 <span class="mono">workspaceRoots</span>。以上为默认检查位置；自定义列表用于补充其他位置。
          </p>
        </details>
        <ul v-if="scanDirs.length" class="space-y-1">
          <li
            v-for="dir in scanDirs"
            :key="dir"
            class="flex min-w-0 items-center gap-2 rounded-md border border-ink-700 bg-ink-900 px-2 py-1.5"
          >
            <FolderTree :size="12" class="shrink-0 text-ink-500" />
            <code class="mono min-w-0 flex-1 truncate text-2xs text-ink-200" :title="dir">{{ dir }}</code>
            <button
              class="shrink-0 rounded p-0.5 text-ink-500 hover:bg-ink-800 hover:text-bad"
              title="移除扫描文件夹"
              :disabled="savingScanDirs"
              @click="removeScanDir(dir)"
            >
              <X :size="12" />
            </button>
          </li>
        </ul>
        <p v-else-if="!loadingScanDirs" class="text-2xs text-ink-500">
          尚未添加自定义文件夹。
        </p>
        <button
          class="btn"
          :disabled="loadingScanDirs || savingScanDirs || pickingScanDir"
          @click="addScanDir"
        >
          <FolderOpen :size="13" />
          {{ pickingScanDir ? '正在选择文件夹…' : savingScanDirs ? '保存中…' : '浏览并添加文件夹' }}
        </button>
      </div>
    </section>

    <!-- Result summary -->
    <div v-if="result" class="grid gap-3 sm:grid-cols-3">
      <div class="panel px-4 py-3">
        <p class="text-2xs uppercase tracking-wider text-ink-400">发现外部 MCP</p>
        <p class="mt-1 text-2xl font-semibold tabular-nums">{{ result.mcps.length }}</p>
        <p class="text-2xs text-ink-500">
          {{ result.mcps.filter((m) => m.alreadyImported).length }} 个已导入 ·
          {{ result.mcps.filter((m) => m.hasPlaceholders).length }} 个含占位符
        </p>
      </div>
      <div class="panel px-4 py-3">
        <p class="text-2xs uppercase tracking-wider text-ink-400">发现 Skills / 规则</p>
        <p class="mt-1 text-2xl font-semibold tabular-nums">{{ result.skills.length }}</p>
        <p class="text-2xs text-ink-500">
          {{ result.skills.filter((s) => s.alreadyImported).length }} 个已导入
        </p>
      </div>
      <div class="panel px-4 py-3">
        <p class="text-2xs uppercase tracking-wider text-ink-400">扫描源文件</p>
        <p class="mt-1 text-2xl font-semibold tabular-nums">{{ result.sources.length }}</p>
        <p class="text-2xs text-ink-500">
          {{ result.sources.filter((s) => s.status === 'parsed').length }} 个成功解析 ·
          {{ result.errors.length }} 个错误
        </p>
      </div>
    </div>

    <!-- Placeholders + import options -->
    <section v-if="pendingPlaceholderKeys.length > 0" class="panel">
      <div class="panel-head">
        <h2 class="panel-title">
          <TriangleAlert :size="15" class="text-warn" />
          占位符填值（导入前）
        </h2>
        <span class="badge badge-warn">{{ pendingPlaceholderKeys.length }} 个</span>
      </div>
      <div class="grid gap-3 px-4 py-3 sm:grid-cols-2">
        <div v-for="item in pendingPlaceholderKeys" :key="item.raw">
          <label class="label">
            <span class="mono text-warn">{{ item.raw }}</span>
            <span class="ml-1 normal-case text-ink-500">({{ item.type }}:{{ item.key }})</span>
          </label>
          <input
            v-model="placeholders[item.key]"
            class="input mono"
            :placeholder="item.type === 'env' ? `留空则读取环境变量 ${item.key}` : `请输入 ${item.key} 的值`"
          />
        </div>
      </div>
      <div class="flex flex-wrap items-center gap-4 border-t border-ink-700 px-4 py-2 text-2xs text-ink-300">
        <label class="flex cursor-pointer items-center gap-1.5">
          <input v-model="allowUnresolved" type="checkbox" class="accent-warn" />
          允许保留未解析占位符（导入后需手动补全）
        </label>
        <label class="flex cursor-pointer items-center gap-1.5">
          <input v-model="overwrite" type="checkbox" class="accent-accent" />
          已存在相同配置时覆盖
        </label>
        <span class="ml-auto text-ink-500">
          <Info :size="11" class="mr-1 inline" />
          <span class="mono">${'{'}input:{'}'}</span> 由你填写，<span class="mono">${'{'}env:{'}'}</span>
          优先从环境变量读取。
        </span>
      </div>
    </section>

    <!-- Tabs -->
    <section class="panel overflow-hidden">
      <div class="flex items-center gap-1 overflow-x-auto border-b border-ink-700 px-2">
        <button
          v-for="tab in TABS"
          :key="tab.key"
          class="tab whitespace-nowrap"
          :class="activeTab === tab.key ? 'tab-active' : ''"
          @click="activeTab = tab.key"
        >
          {{ tab.label }}
          <span class="ml-1.5 rounded-full bg-ink-800 px-1.5 py-0.5 text-2xs tabular-nums text-ink-400">
            {{ countFor(tab.apps).mcps + countFor(tab.apps).skills }}
          </span>
        </button>
        <div class="ml-auto flex shrink-0 items-center gap-1 py-1 pr-1">
          <button class="btn btn-ghost btn-xs" @click="selectAllInTab">全选本页</button>
          <button class="btn btn-ghost btn-xs" @click="clearSelection">清空选择</button>
        </div>
      </div>

      <div class="max-h-[32rem] overflow-auto">
        <!-- MCP table -->
        <div v-if="mcpsForTab.length" class="border-b border-ink-800">
          <p class="sticky top-0 z-10 flex items-center gap-1.5 bg-ink-800 px-4 py-1.5 text-2xs font-semibold uppercase tracking-wider text-ink-300">
            <Server :size="12" />外部 MCP 服务器（{{ mcpsForTab.length }}）
          </p>
          <ul class="divide-y divide-ink-800">
            <li v-for="mcp in mcpsForTab" :key="mcp.id" class="px-4 py-2">
              <div class="flex items-start gap-3">
                <input
                  type="checkbox"
                  class="mt-1 shrink-0 accent-accent"
                  :checked="selectedMcps.has(mcp.id)"
                  :disabled="mcp.alreadyImported || Boolean(mcp.parseError)"
                  @change="toggleMcp(mcp.id)"
                />
                <div class="min-w-0 flex-1">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="mono text-xs font-medium text-ink-100">{{ mcp.serverId }}</span>
                    <span class="badge badge-idle">{{ mcp.transport }}</span>
                    <span v-if="mcp.alreadyImported" class="badge badge-ok">
                      <CircleCheck :size="10" />已导入
                    </span>
                    <span v-if="mcp.hasPlaceholders" class="badge badge-warn">
                      <TriangleAlert :size="10" />含占位符
                    </span>
                    <span
                      v-for="sharedApp in mcp.sharedWith ?? []"
                      :key="sharedApp"
                      class="badge badge-violet"
                      :title="`该配置通过软/硬链接共享至 ${formatSharedApp(sharedApp)}`"
                    >
                      <Link2 :size="10" />共享至 {{ formatSharedApp(sharedApp) }}
                    </span>
                    <span v-if="mcp.parseError" class="badge badge-bad">解析失败</span>
                  </div>
                  <p class="mt-0.5 truncate text-2xs text-ink-500" :title="mcp.sourcePath">
                    {{ mcp.sourcePath }}
                  </p>
                  <pre
                    v-if="mcp.parseError"
                    class="mt-1 whitespace-pre-wrap rounded bg-bad/10 px-2 py-1 text-2xs text-bad"
                  >{{ mcp.parseError }}</pre>
                  <div v-if="mcp.hasPlaceholders" class="mt-1 flex flex-wrap gap-1">
                    <span
                      v-for="placeholder in mcp.placeholders"
                      :key="placeholder.raw + placeholder.path"
                      class="mono rounded border border-warn/40 bg-warn/10 px-1.5 py-0.5 text-2xs text-warn"
                      :title="placeholder.path"
                    >
                      {{ placeholder.raw }}
                    </span>
                  </div>
                </div>
              </div>
            </li>
          </ul>
        </div>

        <!-- Skills table -->
        <div v-if="skillsForTab.length">
          <p class="sticky top-0 z-10 flex items-center gap-1.5 bg-ink-800 px-4 py-1.5 text-2xs font-semibold uppercase tracking-wider text-ink-300">
            <Sparkles :size="12" />Skills / 规则 / 指令（{{ skillsForTab.length }}）
          </p>
          <ul class="divide-y divide-ink-800">
            <li v-for="skill in skillsForTab" :key="skill.id" class="px-4 py-2">
              <div class="flex items-start gap-3">
                <input
                  type="checkbox"
                  class="mt-1 shrink-0 accent-accent"
                  :checked="selectedSkills.has(skill.id)"
                  :disabled="skill.alreadyImported || Boolean(skill.parseError)"
                  @change="toggleSkill(skill.id)"
                />
                <div class="min-w-0 flex-1">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="text-xs font-medium text-ink-100">{{ skill.name }}</span>
                    <span class="badge badge-idle">{{ skill.kind }}</span>
                    <span v-if="skill.alreadyImported" class="badge badge-ok">
                      <CircleCheck :size="10" />已导入
                    </span>
                    <span
                      v-for="sharedApp in skill.sharedWith ?? []"
                      :key="sharedApp"
                      class="badge badge-violet"
                      :title="`该资产通过软/硬链接共享至 ${formatSharedApp(sharedApp)}`"
                    >
                      <Link2 :size="10" />共享至 {{ formatSharedApp(sharedApp) }}
                    </span>
                    <span v-for="tag in skill.tags" :key="tag" class="badge badge-accent">{{ tag }}</span>
                  </div>
                  <p v-if="skill.description" class="mt-0.5 line-clamp-2 text-2xs text-ink-400">
                    {{ skill.description }}
                  </p>
                  <p class="mt-0.5 truncate mono text-2xs text-ink-500" :title="skill.sourcePath">
                    <FolderTree :size="10" class="mr-1 inline" />{{ skill.sourcePath }}
                  </p>
                </div>
              </div>
            </li>
          </ul>
        </div>

        <p
          v-if="!mcpsForTab.length && !skillsForTab.length"
          class="px-4 py-12 text-center text-xs text-ink-500"
        >
          {{ result ? '该来源下未发现任何资产。' : '点击右上角「一键扫描」开始。' }}
        </p>
      </div>
    </section>

    <!-- Import report -->
    <section v-if="lastImport" class="panel">
      <div class="panel-head">
        <h2 class="panel-title">
          <Upload :size="15" class="text-ok" />
          导入结果
        </h2>
      </div>
      <div class="grid gap-3 px-4 py-3 sm:grid-cols-2">
        <div>
          <p class="label">已导入 MCP</p>
          <p class="text-xs text-ok">{{ lastImport.importedMcps.join(', ') || '—' }}</p>
        </div>
        <div>
          <p class="label">已导入 Skills</p>
          <p class="text-xs text-ok">{{ lastImport.importedSkills.join(', ') || '—' }}</p>
        </div>
        <div v-if="lastImport.skipped.length" class="sm:col-span-2">
          <p class="label">已跳过</p>
          <ul class="space-y-0.5 text-2xs text-warn">
            <li v-for="item in lastImport.skipped" :key="item.id">
              <span class="mono">{{ item.id }}</span> — {{ item.reason }}
            </li>
          </ul>
        </div>
        <p class="sm:col-span-2 text-2xs text-ink-500">
          导入完成后仍处在「已注册但未暴露」状态 —— 请前往
          <router-link to="/tools" class="text-accent hover:underline">暴露开关矩阵</router-link>
          为当前 Profile 打开具体工具。
        </p>
      </div>
    </section>

    <!-- Source report -->
    <section v-if="result?.sources.length" class="panel">
      <div class="panel-head">
        <h2 class="panel-title">
          <FolderTree :size="15" class="text-ink-400" />
          扫描源明细
        </h2>
        <span class="text-2xs text-ink-500">{{ selectableCount }} 项可导入</span>
      </div>
      <div class="max-h-56 overflow-auto">
        <table class="table-dense">
          <thead>
            <tr>
              <th>来源</th>
              <th>状态</th>
              <th>MCP</th>
              <th>Skill</th>
              <th>路径</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="source in result.sources" :key="source.path">
              <td class="text-ink-300">{{ source.sourceApp }}</td>
              <td class="text-2xs font-medium" :class="sourceStatusTone(source.status)">
                {{ source.status }}
              </td>
              <td class="tabular-nums text-ink-300">{{ source.mcpCount }}</td>
              <td class="tabular-nums text-ink-300">{{ source.skillCount }}</td>
              <td class="mono max-w-[28rem] truncate text-2xs text-ink-500" :title="source.path">
                {{ source.path }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>