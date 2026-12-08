继续项目开发，严格遵循 `AGENTS.md` 与 `docs/SPEC.md` 第 3.2、3.4、3.5 节规格。

现在执行 **Phase 3：Skills 仓库引擎、外部 MCP 懒加载连接池、Flat/Meta 双模式路由与审计日志**。

### 本阶段任务
1. **Skills 引擎** `server/src/modules/skills/skills.service.ts`：
   - 解析 `hub.config.json` 中已注册的 Skills（目录型 `SKILL.md` 及单文件 `.md`/`.mdc`），解析 YAML Frontmatter（`name`/`description`/`tags`），索引附属 `references/`、`templates/`。
   - **独立安全范围**：只读权限严格限定在对应已注册 Skill 自身目录内（通过 `realpath` 校验防穿越），不受 `workspaceRoots` 或 `~/.gemini` 黑名单误伤。
   - 暴露 `skill_list`、`skill_read`、`skill_read_asset`（全标 `readOnlyHint: true`）。
   - 实现 `buildSkillIndexPrompt(enabledSkillIds, maxChars=3500)` 生成单行精简索引，接入 `initialize.instructions`（整体严格 ≤ 8KB）。
2. **外部 MCP 懒加载连接池** `server/src/modules/mcp-pool/mcp-pool.service.ts`：
   - 支持上游 `stdio` (`StdioClientTransport`，懒加载、闲置超时回收 + Windows 进程树清理) 和 `http` (`StreamableHTTPClientTransport`，兼容 `url` 与 `serverUrl`、自定义 `headers`)。
   - 命名空间 `{safeServerId}__{rawToolName}`，支持单 Tool 白名单与用户自定义 `annotationOverrides`，原样透传文本与图片 `content`。
3. **升级 `tool-registry.service.ts`**：
   - 聚合「内置工具 + Skills 工具 + 外部 MCP 工具（精确到单 Tool 粒度）」。
   - 实现 `exposeMode === "meta"` 动态模式：仅向 Gemini 暴露 `hub_discover_tools`、`hub_get_tool_schema`、`hub_invoke_tool` 三个元工具，并校验底层权限。
4. **审计日志与实时事件**：
   - 每次 `tools/call` 记录时间、Profile、工具名、脱敏参数、耗时 ms、状态、错误摘要写入 SQLite `audit_logs`，并通过 EventEmitter 广播供 Admin SSE 订阅。

### 必须配套测试
编写 `server/src/__tests__/phase3.pool-skills-meta.test.ts`：
1. 搭建最小本地 Mock Stdio MCP（含文本和图片工具），测试懒加载、命名空间、`annotationOverrides`、单工具禁用、图片透传、闲置 1 秒自动回收。
2. Skills 测试：验证位于模拟 `~/.gemini/config/skills/demo/` 下的 Skill 可正常被 `skill_read` 与 `skill_read_asset` 读取（不被 `fs_read` 黑名单误伤），且 `../` 越权被拦；验证 `initialize.instructions` 包含其单行索引且总长 ≤ 8KB。
3. Meta 模式测试：切换 `exposeMode: "meta"` 后仅暴露 3 个元工具，完整走通发现与调用且拦截未授权工具。
4. 审计日志测试：调用后 SQLite `audit_logs` 有脱敏记录。

### 验收要求
运行 `npm run typecheck` 和 `npm test` 全部通过后停止汇报，不要进入 Phase 4。