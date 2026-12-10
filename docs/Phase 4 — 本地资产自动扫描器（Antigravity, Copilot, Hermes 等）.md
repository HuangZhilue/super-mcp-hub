继续项目开发，严格遵循 `AGENTS.md` 与 `docs/SPEC.md` 第 3.6 节规格（严格只读，绝不修改被扫描的原文件）。

现在执行 **Phase 4：全自动本地 AI 资产发现与非破坏导入引擎**。

### 本阶段任务
在 `server/src/modules/scanner/` 实现可扩展扫描器（每个适配器都支持注入环境路径上下文以便单元测试）：
1. `scanner.types.ts`：定义标准化 `DiscoveredMcp`（含 `sourceApp`, `sourcePath`, `transport`, `config`, `hasPlaceholders`, `placeholders[]`, `alreadyImported`, `parseError?`）和 `DiscoveredSkill`。
2. 在 `adapters/` 实现 5 个适配器：
   - `antigravity.adapter.ts`：扫描 `~/.gemini/config/mcp_config.json`、旧版 `~/.gemini/antigravity/mcp_config.json`、`<ws>/.agents/mcp_config.json`（兼容 `url` 与 `serverUrl`）；扫描 `~/.gemini/config/plugins/*` 和 `<ws>/.agents/plugins/*` 内捆绑的 MCP/Skills；扫描各路径下 `skills/*/SKILL.md`、`rules/*.md`、`AGENTS.md`、`GEMINI.md`。
   - `vscode-copilot.adapter.ts`：扫描 `%APPDATA%/Code/User/mcp.json`、`Code - Insiders`、`<ws>/.vscode/mcp.json`（顶层键 **`servers`**）；扫描 `~/.copilot/mcp-config.json`、`<ws>/.mcp.json`（顶层键 **`mcpServers`**）；识别 `${input:...}`/`${env:...}` 占位符；扫描 `.github/copilot-instructions.md`、`.github/instructions/*.instructions.md`、`.github/skills/`、`~/.copilot/skills/`。
   - `hermes.adapter.ts`：用 `yaml` 解析 `%LOCALAPPDATA%/hermes/config.yaml` 和 `~/.hermes/config.yaml` 的 **`mcp_servers`**；扫描对应 `skills/*/SKILL.md`。
   - `claude-cursor.adapter.ts`：扫描 Claude Desktop、Claude Code、Cursor 的 MCP 配置、Skills 与 `.cursor/rules/*.mdc`、`CLAUDE.md`。
   - `custom.adapter.ts`：扫描用户自定义的 `customScanPaths`；控制台可用 Windows 文件夹选择器添加自定义扫描目录，递归查找常见 MCP 配置、Skills 与 Markdown 文档，补充工具默认路径。
3. `discovery.service.ts`：
   - 并行扫描、单项 JSON/YAML 损坏或无权限不崩溃（返回 `parseError`）、去重并比对现有配置标记 `alreadyImported`。
   - `importDiscoveredItems(items)`：支持导入时替换占位符环境变量，将选中项写入 `hub.config.json`（默认不自动启用暴露，需在开关矩阵手动勾选）。

### 必须配套测试
编写 `server/src/__tests__/phase4.scanner.test.ts`：
- 构造虚拟目录 Fixture 同时包含 Antigravity（含插件内 MCP 与 `serverUrl`）、VS Code（`servers` + `${input:token}`）、Copilot CLI（`mcpServers`）、Hermes（YAML `mcp_servers` + `SKILL.md`）、Cursor（`.mdc`）及一个损坏 JSON。
- 验证所有正常资产解析正确、占位符准确标出、损坏文件不崩溃、导入后原 Fixture 文件内容与修改时间零变化。

### 验收要求
运行 `npm run typecheck` 和 `npm test` 全部通过后停止汇报，不要进入 Phase 5。