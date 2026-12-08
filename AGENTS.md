# AGENTS.md - Super MCP Hub 工程纪律与安全红线

你正在从零构建 **Super MCP Hub**（运行在 Windows 10/11 本机的个人超级 MCP 聚合网关、远程开发底座与 Vue 3 可视化管理控制台，通过 FRP + VPS Nginx 暴露给 Gemini Remote MCP）。

## 1. 最高执行原则
- 严格以 `docs/SPEC.md` 为唯一真相源，不得擅自更改双端口隔离架构、OAuth 2.1/DCR 规范、工具名称或数据结构。
- 每次只完成当前 Prompt 指定的单个 Phase，禁止提前实现后续 Phase，禁止用 `TODO` / 空函数敷衍。
- 每个 Phase 结束前必须运行 `npm run typecheck` 和 `npm test` 且 100% 通过后才能汇报完成。

## 2. 安全红线（绝对不可违反）
1. **双端口物理隔离**：
   - `GATEWAY_PORT`（默认 `3333`，绑定 `127.0.0.1` 供 FRP 映射）：**仅允许**暴露 `/.well-known/*`、`/oauth/*`、`/mcp`、`/health`，以及显式开启 `publicDiffReview` 时的短时效 `/review/:token` 与 `/api/review/:token*`。**绝对禁止**挂载任何 `/api/admin/*` 或管理控制台页面。
   - `ADMIN_PORT`（默认 `3334`，强制绑定 `127.0.0.1`）：仅承载 `/api/admin/*` 与 Vue 管理控制台，永不对外映射。
2. **工作区沙箱 + 凭据硬黑名单**：
   - 所有 `fs_*`、`git_*`、`exec_*` 路径必须经过 `workspace.guard.ts` 的 `fs.realpathSync` 校验（新建文件校验最近已存在祖先目录），彻底封死 `..` 路径穿越与符号链接逃逸。
   - 即使配置出错，`workspace.guard.ts` 也必须硬编码拒绝访问以下敏感路径：`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、`~/.docker`、`~/.config/gh`、`~/.gemini` 以及 Hub 自身的 `.env`、`config/`、`data/` 目录。
   - **解耦注意**：`scanner/`（仅在本地后端只读扫描）与 `skills.service.ts`（仅只读已显式导入注册的单个 Skill 目录）不受 `workspaceRoots` 限制，但仍须严格校验文件位于对应 Skill 目录内防止穿越。
3. **OAuth 2.1 + DCR 强制规范**：
   - 必须同时支持「预注册静态 Client（`.env`）」和「动态客户端注册 `POST /oauth/register`（RFC 7591）」。
   - `/oauth/register` 与 `/oauth/authorize` 必须校验所有 `redirect_uri` 严格匹配 Google 官方回调正则 `^https://oauth-redirect[a-z0-9-]*\.googleusercontent\.com/`（或 `.env` 中 `OAUTH_EXTRA_REDIRECT_PREFIXES` 测试白名单），否则直接 400 拒绝。
   - `/oauth/token` 刷新令牌必须遵循 Google Persistent Linking：**严禁轮换 `refresh_token`**，刷新时原样返回同一个 `refresh_token` 并延长其服务端过期时间。
   - 凭据与主密码只能来自 `.env`，严禁写入 `hub.config.json` 或回传给前端。
4. **Windows 进程树彻底清理**：
   - 终止 Shell 子进程或外部 `stdio` MCP 子进程时，在 `win32` 平台必须通过 `taskkill /pid <pid> /T /F` 杀死整棵进程树，严禁仅调用 `proc.kill()` 留下僵尸子进程。
5. **只读扫描原则**：
   - 自动扫描 Antigravity / VS Code / Copilot / Hermes / Claude / Cursor 配置时严格只读，绝不修改原工具的任何配置文件。

## 3. 代码与运行环境规范
- Node.js >= 22.13 (LTS)，ESM (`"type": "module"`)，TypeScript `strict: true`。
- SQLite 直接使用 Node 内置 `node:sqlite` (`DatabaseSync`)，避免 Windows 下 `better-sqlite3` 触发 `node-gyp` 编译失败。
- 所有暴露给 Gemini 的 Tool 必须附带准确 `annotations`（`readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`）。
- 所有外部输入用 `zod` 校验；所有日志自动递归脱敏（屏蔽 `secret|password|token|authorization|apikey`）。