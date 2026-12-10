继续项目迭代，严格遵循 `AGENTS.md` 全部 5 条安全红线与 `docs/SPEC.md` 架构边界，在 Phase 7 交付基线（Commit `f517737`）之上执行体验与功能综合升级。

现在执行 **Phase 8：工作区发现增强、全局 `.agents` 与 Windows 软/硬链扫描去重、Meta 读写分离 4 元工具及反代真实 IP 提取**（已落地于 Commit `a0712ac`）。

---

### 一、升级背景（真实线上接入痛点）

Phase 7 上线接入在线 Gemini Remote MCP 实测后，暴露出 4 类高频体验与运维痛点：
1. **路径迷失**：Gemini 开局习惯向 `fs_list` 传入 `"."` 或省略 `dirPath`，在多工作区场景下直接触发 `Access denied`，导致反复试错。
2. **Windows 全局共享资产漏扫与重复**：本机广泛使用 `%USERPROFILE%\.agents` 作为统一共享源，并通过 `mklink /D`（目录符号链接）、`mklink /J`（Junction 联接点）或 `/H`（硬链接）分发给 Antigravity / Claude / Copilot / Hermes；原有扫描器依赖 `entry.isDirectory()` 会跳过 Junction/软链，且未按真实路径合并去重。
3. **Meta 模式轮次冗余且读写未分流**：原有 3 元工具中 `hub_invoke_tool` 统一标为非只读（易触发客户端二次确认），且 `hub_discover_tools` 不带 Schema，导致每次调用都要额外浪费一轮 `hub_get_tool_schema`。
4. **反代 IP 失真**：经由 VPS OpenResty/Nginx → FRPS → 本机 FRPC 转发到 `127.0.0.1:3333` 后，Gateway 未信任回环代理头，导致审计日志和 OAuth IP 限流全部落到 `127.0.0.1`。

---

### 二、本阶段任务与实现细则

#### 1. 工作区发现增强与智能回退
- **新增内置只读工具 `workspace_list`**（`server/src/modules/dev-tools/file.tools.ts`）：
  - `annotations`: `{ title: "List Workspaces", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }`。
  - 逐一检查已配置的 `workspaceRoots`，返回 JSON 结构化清单：目录绝对路径、是否存在 (`exists`)、是否为 Git 仓库 (`isGitRepo`)、以及是否存在 `AGENTS.md` / `GEMINI.md` (`hasAgentsMd` / `hasGeminiMd` / `instructionFiles`)。
  - 默认纳入 `DEFAULT_BUILTIN_TOOL_IDS`（`server/src/core/config.store.ts` 与 `config/hub.config.example.json`），默认内置工具数由 18 个增至 **19 个**；旧配置可在控制台「暴露开关矩阵」一键勾选开启。
- **优化 `fs_list`**（`server/src/modules/dev-tools/file.tools.ts`）：
  - `dirPath` 改为可选参数；当 `dirPath` 省略、为空字符串、`"."`、`".\\"` 或 `"./"` 时：
    - 若 `workspaceRoots` 仅有 1 个目录，自动以该目录作为目标返回目录树；
    - 若配置了多个目录，直接返回非报错的允许绝对路径清单供模型选择；
    - 若 `workspaceRoots` 为空，返回清晰的配置引导错误。
- **优化 `workspace.guard.ts` 普通越权提示**（`server/src/modules/dev-tools/workspace.guard.ts`）：
  - 仅针对 `OUTSIDE_WORKSPACE`（不在白名单内）的普通错误，在报错文本末尾附带 `Configured workspaceRoots: [...]`，帮助已鉴权的 Gemini 在下一轮自动纠正路径。
  - **安全红线保持**：`BLOCKED_SENSITIVE_PATH`（凭据目录硬黑名单拦截）保持原样，**绝不**泄露任何黑名单路径或 `workspaceRoots`。

#### 2. 全局 `%USERPROFILE%\.agents` 扫描源 + Windows `mklink` 软/硬链支持与智能去重
- **新增全局共享适配器 `SharedAgentsAdapter`**（`server/src/modules/scanner/adapters/shared-agents.adapter.ts`）：
  - 来源标识 `sourceApp: "shared-agents"`，注册在 `DEFAULT_SCANNER_ADAPTERS` 首位。
  - 严格只读扫描 `%USERPROFILE%\.agents` 下的 `mcp_config.json`、`plugins/*`（内置 MCP 与 `skills/`）、`skills/`（含嵌套子目录）、`rules/*.md` 与 `AGENTS.md`。
- **全面修复 Windows `mklink`（`/D` 符号链接、`/J` Junction、`/H` 硬链接）遍历**（`server/src/modules/scanner/scan.util.ts`、`antigravity.adapter.ts`、`skills.service.ts`）：
  - 抽离统一辅助函数 `safeRealPath`、`canonicalTargetKey`（目录/软链按 `fs.realpathSync` 规范化；多硬链文件通过 `fs.statSync(..., { bigint: true })` 的 `(dev, ino)` 识别同一底层文件）、`resolveDirentTarget`（遇到 `entry.isSymbolicLink()` 必须通过 `try { fs.statSync(fullPath) } catch { return null }` 识别真实目标并静默跳过坏链）、`listSubdirectories`、`findFilesByNameRecursive`。
  - `scanSkillsContainer` 升级为支持嵌套分类子目录（如 `skills/<category>/<name>/SKILL.md`）并维护 `visitedRealPaths: Set<string>` 彻底防止循环软链/Junction 死循环。
  - `skills.service.ts` 的 `findSkillMarkdownInDir` 同步补齐对软链 `skill.md` 的识别，确保通过 `mklink` 链接的 Skill 目录及 `references/`、`templates/` 附属文件 100% 可读，且依然严格防 `../` 越权穿越。
- **按真实目标路径去重与 `sharedWith` 标注**（`server/src/modules/scanner/discovery.service.ts`、`scanner.types.ts`）：
  - 在 `DiscoveredSkill` 与 `DiscoveredMcp` 上新增 `sharedWith?: string[]` 字段。
  - `dedupeSkillsByRealPath` / `dedupeMcpsByRealPath` 将指向同一真实路径/文件 ID 的跨工具发现合并为 1 条资产记录：优先保留 `shared-agents`（`%USERPROFILE%\.agents`）为主记录，其次保留非软链的真实路径，并将关联链接它的其他来源工具去重排序写入 `sharedWith`。
  - `importDiscoveredItems` 导入 Skill 时保存 `safeRealPath` 解析后的规范真实路径，并在重复扫描时按 `canonicalTargetKey` 精准标出 `alreadyImported`。
- **前端可视化升级**（`web/src/api/client.ts`、`web/src/views/DiscoveryView.vue`）：
  - 来源筛选 Tab 新增首位的 **「全局共享 (.agents)」** 分类并设为默认 Tab。
  - 在 MCP 与 Skill 卡片上为存在 `sharedWith` 的条目展示紫色「共享至 <工具名>」小徽章。

#### 3. Meta 模式升级：读写分离 4 元工具 + 零冗余内联 Schema
- **元工具升级（3 → 4）**（`server/src/modules/gateway/tool-registry.service.ts`）：
  1. `hub_discover_tools(query?, category?, serverId?, includeSchema=true)`（`readOnlyHint: true`）：
     - 返回匹配工具清单（含 `name`、`category`、`serverId?`、`readOnlyHint`、`description`、`annotations`）以及当前 `workspaceRoots` 摘要。
     - **省轮次优化**：当命中工具数 **≤ 8** 且 `includeSchema !== false` 时，自动随列表内联完整 `inputSchema`（并返回 `inlineSchemasIncluded: true`），省去下一轮 `hub_get_tool_schema` 往返。
  2. `hub_get_tool_schema(toolName)`（`readOnlyHint: true`）：按需查询单个已授权工具完整 `inputSchema` 与 `annotations`。
  3. **`hub_invoke_readonly(toolName, arguments)`**（`readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false`）：
     - 底层强制校验目标工具在当前 Profile 中已启用**且最终生效的 `annotations.readOnlyHint === true`**（对外部 MCP 严格尊重 `annotationOverrides` 覆写结果）。
     - 若目标工具非只读，拒绝执行且不产生副作用，返回明确错误提示：`Tool "<name>" is not read-only; please call hub_invoke_tool instead.`。
  4. `hub_invoke_tool(toolName, arguments)`（`readOnlyHint: false`）：执行写文件、Git 变更、终端命令等带副作用工具，同时向后兼容调用只读工具。
- **动态指令同步**（`buildInstructions()`）：
  - 在 `direct` / `handoff` 工作流中补充引导优先调用 `workspace_list` 确认工作区；
  - 在 `exposeMode === "meta"` 段落明确指导模型：**只读工具优先用 `hub_invoke_readonly`，写/执行类工具用 `hub_invoke_tool`**，并说明命中 ≤ 8 个工具时无需再单独查 Schema。

#### 4. Gateway 反代真实客户端 IP 提取
- **回环代理信任**（`server/src/index.ts`）：
  - 在 `createGatewayApp()` 中设置 `app.set('trust proxy', 'loopback')`（仅作用于 Gateway 端口，Admin 端口保持本机直连不开启）。
  - 经由 VPS OpenResty/Nginx → FRPS → 本机 FRPC 转发的请求可正确解析 `X-Forwarded-For` 中的真实客户端 IP，供 SQLite 审计日志记录与 OAuth IP 滑动窗口限流使用。

---

### 三、变更文件清单（共 18 个文件，+1590 / -103 行）

| 类别 | 文件路径 | 变更摘要 |
| :--- | :--- | :--- |
| 内置工具与守卫 | `server/src/modules/dev-tools/file.tools.ts` | 新增 `workspace_list`；优化 `fs_list` 缺省/`"."` 单多工作区回退 |
| 内置工具与守卫 | `server/src/modules/dev-tools/workspace.guard.ts` | `OUTSIDE_WORKSPACE` 报错附带 `Configured workspaceRoots`（黑名单拦截零泄露） |
| 配置默认值 | `server/src/core/config.store.ts`、`config/hub.config.example.json` | 默认启用工具列表纳入 `workspace_list`（18 → 19） |
| 资产扫描器 | `server/src/modules/scanner/adapters/shared-agents.adapter.ts` | **[NEW]** `%USERPROFILE%\.agents` 一等只读扫描适配器 |
| 资产扫描器 | `server/src/modules/scanner/scan.util.ts` | 软链/Junction/硬链识别、坏链静默跳过、循环链接防死循环与嵌套 Skill 扫描 |
| 资产扫描器 | `server/src/modules/scanner/adapters/antigravity.adapter.ts` | 插件目录与 MCP 配置遍历切换为统一软链安全辅助函数 |
| 资产扫描器 | `server/src/modules/scanner/scanner.types.ts`、`discovery.service.ts` | 新增 `shared-agents`、`sharedWith`、真实路径去重与规范路径导入 |
| Skills 引擎 | `server/src/modules/skills/skills.service.ts` | `findSkillMarkdownInDir` 补齐软链 `skill.md` 识别 |
| Meta 网关 | `server/src/modules/gateway/tool-registry.service.ts` | Meta 模式升级为 4 元工具、内联 Schema (≤ 8)、`hub_invoke_readonly` 强校验与指令同步 |
| 网关反代 | `server/src/index.ts` | `createGatewayApp()` 启用 `app.set('trust proxy', 'loopback')` |
| Vue 控制台 | `web/src/api/client.ts`、`web/src/views/DiscoveryView.vue` | 新增「全局共享 (.agents)」Tab 及 `sharedWith` 共享来源徽章 |
| 测试套件 | `server/src/__tests__/upgrades.test.ts` | **[NEW]** 4 项升级专项单测/集成测试（含 Windows Junction 跨目录去重） |
| 测试套件 | `phase2` / `phase3` / `phase5` 测试文件 | 同步更新内置工具数（19）与 Meta 元工具集（4）断言 |

---

### 四、安全红线核查与验收结果

#### 安全红线复核
1. **双端口物理隔离**：`trust proxy: loopback` 仅启用在 Gateway（3333）；Admin（3334）仍严格绑定回环且隔离测试全绿。
2. **工作区沙箱与黑名单**：`OUTSIDE_WORKSPACE` 仅返回用户白名单，绝不泄露黑名单路径；`skills.service.ts` 在读取 Junction 链接的 Skill 时仍严格通过 `realpath` 拦截 `../` 逃逸。
3. **OAuth 2.1 + DCR**：DCR 限流在 `trust proxy: loopback` 下按真实转发 IP 独立计桶，不再误合并到 `127.0.0.1`。
4. **只读扫描原则**：新增 `SharedAgentsAdapter` 与所有 `scan.util.ts` 软链解析逻辑严格只读，零写入操作。
5. **工具注解规范**：`workspace_list` 与 `hub_invoke_readonly` 均完整声明 `readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false`。

#### 验收通过记录
- `npm run typecheck`（`server` + `web`）：**PASS（0 错误）**
- `npm run build`（`server/dist` + `web/dist`）：**PASS**
- `npm test`：**9 个测试文件，共 89 个测试用例 100% 通过**（较 Phase 7 新增 `upgrades.test.ts` 5 个综合用例）。

---

### 五、线上实战运维备忘

1. **VPS 反代透传真实 IP 核对**：若启用 `trust proxy: loopback` 后审计日志仍显示 `127.0.0.1`，需检查 VPS 侧 OpenResty/Nginx 对应 `location` 块是否配置了 `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` 并已重载。
2. **应对 Gemini App 单轮 10 轮上限的最佳实践**：
   - 大型需求建议采用 **「本地 Antigravity 摸底并拆出 `docs/plans/sub-xx.md`（每个子计划 3~6 个文件） → 在线 Gemini 按子计划逐个执行（4~6 轮稳过）」** 的双端协同模式；
   - 日常开发可在控制台精简 Profile 暴露的外部 MCP 工具数量（如仅启用高频 TAPD 工具），充分利用 Meta 模式 ≤ 8 个自动内联 Schema 或直接切 `flat` 模式省去探索轮次。
