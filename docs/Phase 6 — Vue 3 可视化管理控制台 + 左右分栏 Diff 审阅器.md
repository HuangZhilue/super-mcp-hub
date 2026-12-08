继续项目开发，严格遵循 `AGENTS.md` 与 `docs/SPEC.md` 第 2 节前端规格。

现在执行 **Phase 6：Vue 3 + Vite + Tailwind CSS 管理控制台与可视化 Diff 审阅页**。

### 本阶段任务
在 `web/` 下实现简洁、高信息密度、深色主题优先的现代工程控制台（全中文界面，Vite 开发期代理 `/api` 到 `http://127.0.0.1:3334`）：

1. **顶部全局栏**：
   - Gateway(3333) 状态灯、当前 Profile 下拉快切、`Flat / Meta` 模式切换、**当前协作模式徽章（直改代码 `direct` / 任务单接力 `handoff` 一键快切）**、红色「紧急吊销全部 Gemini 授权」按钮。
2. **页面 1：仪表盘 (`DashboardView.vue`)**：
   - 暴露工具计数（超过 25 个给出“建议精简或切 Meta 模式”黄色提示）、活跃 MCP 进程数、今日调用统计。
   - **「一键体检 (Doctor)」卡片**：调用 `/api/admin/doctor`，用绿/黄/红图标逐项展示双端口隔离、公网 HTTPS、OAuth/DCR、`git`/`rg` 与 MCP 探活结果。
   - **Gemini 绑定速查卡**：显示 `${HUB_PUBLIC_URL}/mcp` 复制按钮、明确提示“支持 Client ID/密钥留空自动 DCR 注册，也支持手动填入 `.env` 凭据”，并醒目标注**避坑提示：Google 按域名绑定连接器，请勿在同一个域名下重复创建多个测试连接器**。
3. **页面 2：本地资产扫描 (`DiscoveryView.vue`)**：
   - 一键扫描，按 Antigravity / VS Code Copilot / Hermes / Claude / Cursor / 自定义分 Tab 展示，占位符高亮且支持导入前填值，勾选一键导入。
4. **页面 3：暴露开关矩阵 (`ToolsMatrixView.vue`) — 核心页**：
   - 分「内置开发底座」、「外部 MCP 服务器」、「本地 Skills 与规则」三区。
   - 外部 MCP 支持「探活/刷新工具」、「展开到单 Tool 粒度勾选开关」、以及手动覆写 `readOnlyHint` 徽章（减少 Gemini 弹窗打断）。
5. **页面 4：场景 Profile (`ProfilesView.vue`)**：
   - 新建/复制/删除/激活 Profile，每个 Profile 可单独配置暴露工具集和 `codingMode`（默认继承全局 `direct`，也可针对特定场景设为 `handoff`）。
6. **页面 5：安全策略与工作区 (`SecurityView.vue`)**：
   - 配置 `workspaceRoots` 白名单目录、默认全局 `codingMode`（单选：**默认：Gemini 直接修改代码** / **可选：大改走 `GEMINI_TASK.md` 双端接力**）、受保护分支、命令黑名单正则、公网 Diff 审阅与二次密码确认开关。
7. **页面 6：实时审计日志 (`AuditLogsView.vue`)**：
   - 接入 `/api/admin/logs/stream` SSE 实时滚动展示调用记录，点击展开脱敏参数与报错详情。
8. **页面 7：可视化 Diff 审阅页 (`DiffReviewView.vue`，路由 `/review/:token`)**：
   - 集成 `diff2html` 渲染类似 GitHub PR 的左右分栏红绿对比（窄屏自动切统一视图），提供「填写 Commit Message 并提交」与「一键回滚到修改前快照」按钮（公网访问时自动弹出主密码二次验证）。

### 验收要求
1. `web/` 下 `npm run typecheck` 和 `npm run build` 零错误打包至 `web/dist`。
2. 根目录 `npm run build` 和 `npm test` 全部通过。
3. 确认生产模式下访问 `http://127.0.0.1:3334` 正常渲染控制台并连通所有 Admin API。完成后停止汇报，不要进入 Phase 7。