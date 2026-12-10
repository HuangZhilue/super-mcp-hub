# Super MCP Hub 完整技术规格书 (SPEC.md)

## 1. 产品目标
在 Windows 本机运行的个人「超级 MCP 聚合总控台与远程开发底座」：
1. **全机资产扫描聚合**：只读扫描本机 Antigravity、VS Code / GitHub Copilot、Copilot CLI、Hermes Agent、Claude Desktop/Code、Cursor 的外部 MCP、插件内置 MCP、Skills 与规则文档，非破坏导入管理。
2. **可视化开关与场景控制**：本地 Vue 3 控制台按「场景 Profile」与「单 Tool 粒度」勾选暴露项，支持 `flat` 扁平与 `meta` 动态路由双模式，支持实时切换协作模式（默认 `direct` 直改代码 / 可选 `handoff` 任务单接力）。
3. **高效安全远程开发底座**：支持批量读文件、内联读图、单文件多处原子补丁（自动出 Unified Diff）、受控 Git 快照与回滚、混合同步/异步终端（Windows 进程树强杀）、以及左右分栏可视化 Diff 审阅页。
4. **公网无缝接入 Gemini App**：符合 Google Connected Apps 规范的 OAuth 2.1（含动态注册 DCR + 预注册双模式 + 持久化不轮换刷新）+ Streamable HTTP `/mcp` 网关，配合 FRP + VPS Nginx（或 CF Tunnel）暴露，附带 `doctor` 一键体检。

---

## 2. 技术栈与工程结构
- **运行环境**：Node.js >= 22.13 (LTS)，npm workspaces
- **后端 (`server/`)**：TypeScript 5.7+、Express 4、`@modelcontextprotocol/sdk`、`zod`、`yaml`、`diff` (jsdiff)、`node:sqlite`、`vitest`、`supertest`
- **前端 (`web/`)**：Vue 3 (`<script setup>`)、Vite、TypeScript、Tailwind CSS、`lucide-vue-next`、`diff2html`

```text
super-mcp-hub/
├── AGENTS.md
├── docs/SPEC.md
├── .env.example
├── package.json                       # workspaces: ["server", "web"]
├── config/
│   └── hub.config.example.json
├── data/                              # gitignored: hub.sqlite
├── scripts/
│   ├── gen-secrets.ps1                # 自动生成随机 OAuth 密钥与主密码写入 .env
│   └── start-windows.ps1              # 一键检查构建并启动双端口服务
├── server/
│   ├── package.json
│   ├── tsconfig.json
│   ├── vitest.config.ts
│   └── src/
│       ├── index.ts                   # 双端口启动入口 (Gateway 3333 + Admin 3334)
│       ├── doctor.cli.ts              # `npm run doctor` 命令行体检入口
│       ├── core/
│       │   ├── env.ts                 # zod 环境变量校验
│       │   ├── config.store.ts        # hub.config.json 原子读写与校验
│       │   ├── db.ts                  # node:sqlite 5 张核心表初始化
│       │   ├── logger.ts              # 脱敏结构化日志
│       │   └── process.util.ts        # 跨平台进程树终止 (Windows taskkill /T /F)
│       ├── modules/
│       │   ├── oauth/
│       │   │   ├── oauth.store.ts     # SQLite: oauth_clients, oauth_auth_codes, oauth_tokens
│       │   │   └── oauth.router.ts    # 双路径 PRM + RFC 8414 + DCR /oauth/register + 授权页 + /oauth/token
│       │   ├── gateway/
│       │   │   ├── mcp-gateway.router.ts    # Streamable HTTP POST/GET/HEAD/DELETE /mcp
│       │   │   └── tool-registry.service.ts # 聚合路由 + Flat/Meta 双模式 + 动态 instructions 构建
│       │   ├── dev-tools/
│       │   │   ├── workspace.guard.ts # realpath 沙箱 + 凭据目录硬黑名单
│       │   │   ├── file.tools.ts      # fs_list, fs_read(含图片), fs_batch_read, fs_search, fs_edit(多补丁), fs_write_new
│       │   │   ├── git.tools.ts       # git_status, git_diff, git_log, git_checkpoint, git_commit, git_rollback
│       │   │   └── shell.tools.ts     # exec_start(混合等待), exec_poll, exec_kill
│       │   ├── skills/
│       │   │   └── skills.service.ts  # SKILL.md 解析 + 轻索引生成(<=8KB) + skill_list/read/read_asset
│       │   ├── mcp-pool/
│       │   │   └── mcp-pool.service.ts # 外部 stdio & http MCP 懒加载连接池 + 注解覆写
│       │   ├── scanner/
│       │   │   ├── scanner.types.ts
│       │   │   ├── adapters/          # antigravity, vscode-copilot, hermes, claude-cursor, custom
│       │   │   └── discovery.service.ts
│       │   ├── review/
│       │   │   ├── review.service.ts  # Diff 快照 + 32 字节短时效 Token + Commit/Rollback
│       │   │   └── review.router.ts   # 受控审阅接口
│       │   ├── doctor/
│       │   │   └── doctor.service.ts  # 系统/端口隔离/公网 HTTPS/OAuth/工具/MCP/FRPC 一键体检
│       │   ├── frpc/
│       │   │   ├── frpc.config.ts     # 配置解析(env 合并) + 按 platform/arch 选内置 frpc + frpc.toml 生成 + Admin 端口硬拦截
│       │   │   ├── frpc.supervisor.ts # 内置 frpc 进程托管(随主程序启停/自动重启/进程树强杀/日志推导隧道状态)
│       │   │   └── frpc.vendor.ts     # 内置二进制自检、按需下载安装、frpc -v 冒烟测试与杀毒拦截识别
│       │   └── admin-api/
│       │       └── admin.router.ts    # 仅挂 3334：全量管理 API + SSE 实时日志流 + Windows 文件夹选择
│       └── __tests__/
└── web/                               # Vue 3 + Vite 管理控制台 + 左右分栏 Diff 审阅器
    ├── package.json
    ├── vite.config.ts
    └── src/
        ├── api/client.ts
        ├── views/
        │   ├── DashboardView.vue      # 状态概览、Doctor 一键体检、Gemini 绑定卡片(含同域名避坑提示)
        │   ├── DiscoveryView.vue      # 一键扫描本机 MCP/插件/Skills 与勾选导入
        │   ├── ToolsMatrixView.vue    # 内置/外部 MCP(单 Tool 粒度)/Skills 开关矩阵 + annotations 覆写
        │   ├── ProfilesView.vue       # 场景 Profile 管理 + Flat/Meta 切换 + CodingMode(直改/接力)切换
        │   ├── SecurityView.vue       # 白名单目录（Windows 原生文件夹选择）、保护分支、命令黑名单、公网 Diff 审阅开关
        │   ├── FrpcView.vue           # 内置 FRPC 开关/连接设置/代理映射/日志与隧道状态
        │   ├── AuditLogsView.vue      # SSE 实时审计日志流与页面级筛选清理（不删除数据库）
        │   └── DiffReviewView.vue     # diff2html 左右分栏 Diff + 一键 Commit/Rollback
        └── App.vue
```

---

## 3. 核心模块规格

### 3.1 OAuth 2.1 + 动态客户端注册 (DCR) (`modules/oauth/`)
全部挂载在 Gateway `3333`（必须挂载 `express.urlencoded({ extended: true })` 和 `express.json()`）：
1. **RFC 9728 双路径受保护资源元数据**（返回完全一致 JSON）：
   - `GET /.well-known/oauth-protected-resource`
   - `GET /.well-known/oauth-protected-resource/mcp`
   ```json
   {
     "resource": "${HUB_PUBLIC_URL}/mcp",
     "authorization_servers": ["${HUB_PUBLIC_URL}"],
     "bearer_methods_supported": ["header"],
     "scopes_supported": ["mcp:tools"]
   }
   ```
2. **RFC 8414 授权服务器元数据** (`GET /.well-known/oauth-authorization-server`)：
   - 返回 `issuer`, `authorization_endpoint` (`/oauth/authorize`), `token_endpoint` (`/oauth/token`), **`registration_endpoint` (`/oauth/register`)**, `response_types_supported: ["code"]`, `grant_types_supported: ["authorization_code", "refresh_token"]`, `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"]`。
3. **RFC 7591 动态客户端注册** (`POST /oauth/register`)：
   - 校验请求中的 `redirect_uris` 非空，且每一项都必须匹配 Google 白名单正则 `^https://oauth-redirect[a-z0-9-]*\.googleusercontent\.com/` 或 `OAUTH_EXTRA_REDIRECT_PREFIXES`。
   - 加 IP 限流（每小时最多 20 次）和总量上限（最多 50 个活跃 DCR 客户端，超限自动淘汰最久未用项）。
   - 生成 `client_id`（`dcr_<random>`）；若请求的 `token_endpoint_auth_method !== "none"` 则同时生成 `client_secret`；写入 SQLite `oauth_clients` 表，返回 `201 Created`。
4. **双模式客户端查找**：同时认可 `.env` 中的预注册静态客户端（`OAUTH_CLIENT_ID` / `OAUTH_CLIENT_SECRET`）与 SQLite `oauth_clients` 中的 DCR 客户端。
5. **授权确认页** (`GET /oauth/authorize` & `POST /oauth/authorize`)：
   - 校验 `client_id` 存在、`redirect_uri` 合法（DCR 客户端必须精确匹配其注册时的 `redirect_uris`；静态客户端须匹配 Google 白名单正则）、`code_challenge_method === "S256"`。
   - 使用 `crypto.timingSafeEqual` 校验 `HUB_MASTER_PASSWORD`，单 IP 5 分钟失败 10 次触发 `429`。
   - 签发 5 分钟一次性 `code` 写入 `oauth_auth_codes`。
6. **Token 签发与持久化刷新** (`POST /oauth/token`)：
   - 兼容 `Basic Auth`、`body client_secret` 和 DCR 公开客户端（`auth_method === "none"` 时强制 PKCE `S256`）。
   - `authorization_code`：强制校验 PKCE `S256` + `redirect_uri` + 一次性消费 `code`，签发 24h `access_token` 和 90d `refresh_token` 存入 SQLite `oauth_tokens`。
   - `refresh_token`：**严禁轮换 `refresh_token`**（遵循 Google Persistent Linking），仅签发新 `access_token` 并将原 `refresh_token` 续期 90 天，原样返回该 `refresh_token`。
7. **`requireBearerAuth` 中间件**：失败返回 `401` + `WWW-Authenticate: Bearer resource_metadata="${HUB_PUBLIC_URL}/.well-known/oauth-protected-resource"`。

### 3.2 Streamable HTTP MCP 网关 (`modules/gateway/`)
挂载在 Gateway `3333` 的 `/mcp`（强制经 `requireBearerAuth`）：
- `HEAD /mcp`：返回 `200`（未鉴权返回 `401` + `WWW-Authenticate`）。
- `GET /mcp`：返回 `405` (`Allow: POST, HEAD, DELETE`)。
- `DELETE /mcp`：返回 `204`。
- `POST /mcp`：处理标准 JSON-RPC 2.0：
  - Notification（无 `id`）返回 `202 Accepted`。
  - `initialize`：协议协商支持 `2025-11-25` / `2025-03-26`，返回 `capabilities: { tools: { listChanged: true } }` 和**动态生成的 `instructions`（总长度严格 ≤ 8KB）**：
    1. **工作模式指令（读取当前 Profile 或全局 `codingMode`）**：
       - **默认 `codingMode: "direct"`（直接开发模式）**：指导 Gemini 优先用 `fs_batch_read` / `fs_search` 调研，动手修改前先调 `git_checkpoint` 存档，优先用 `fs_edit`（支持多处原子补丁）直接完成代码修改（无论小改或大改），改完后用 `exec_start` 跑测试验证，最后用 ```` ```diff ```` 展示改动并附上 Diff 审阅链接。
       - **可选 `codingMode: "handoff"`（双端接力模式）**：指导 Gemini 小范围改动可直接修改；涉及跨多文件大型重构时，先产出完整方案写入项目根目录 `GEMINI_TASK.md` 交由本地 Antigravity 执行，待用户告知完成后再用 `git_diff` 验收。
    2. **轻索引注入**：自动附上当前 `workspaceRoots` 列表、各项目存在的 `AGENTS.md`/`GEMINI.md` 路径，以及当前 Profile 已启用 Skills 的单行索引（`- <id>: <description>`），省去每轮开局额外调一次 `skill_list`。
  - `tools/list`：实时读取当前 Profile，所有工具必须携带 `annotations`。
  - `tools/call`：校验工具启用权限 -> 执行 -> 透传 MCP `content` 数组（含文本与图片）-> 写入 SQLite `audit_logs` 并推送 SSE。
- **双暴露模式 (`exposeMode`)**：
  - `flat`（默认）：扁平暴露当前 Profile 启用的全部工具。
  - `meta`：仅暴露 `hub_discover_tools` (`readOnlyHint: true`)、`hub_get_tool_schema` (`readOnlyHint: true`)、`hub_invoke_tool` (`readOnlyHint: false`) 三个元工具。

### 3.3 内置开发底座 (`modules/dev-tools/`)
受 `workspace.guard.ts` 保护（`realpath` 白名单 + 凭据目录硬黑名单），单次文本输出上限 32KB：

| 工具名 | 核心参数 | Annotations | 关键行为 |
| :--- | :--- | :--- | :--- |
| `fs_list` | `dirPath`, `maxDepth=2` | `readOnlyHint: true` | 列出目录树，自动忽略 `node_modules`/`.git`/`dist` |
| `fs_read` | `filePath`, `startLine=1`, `endLine=250` | `readOnlyHint: true` | 文本文件返回带行号内容（单次最多 300 行）；**若为 ≤5MB 的 `.png/.jpg/.jpeg/.webp` 图片，直接返回 MCP `image` 内容块（base64）** |
| `fs_batch_read` | `items: Array<{filePath, startLine?, endLine?}>`（上限 10 项） | `readOnlyHint: true` | 单次调用批量读取多个文本代码片段，大幅压缩远程 MCP 往返轮次 |
| `fs_search` | `query`, `dirPath`, `glob?`, `isRegex=false` | `readOnlyHint: true` | 优先调 `rg --json`，无 `rg` 降级纯 Node 递归搜索，限前 80 条 |
| `fs_edit` | `filePath`, `oldText?`, `newText?`, `edits?: Array<{oldText, newText, expectedCount?}>`, `createReviewLink=false` | `readOnlyHint: false, destructiveHint: false` | 支持单处替换或**单文件多处原子补丁（全部校验唯一匹配后才一次写入，任何一处不匹配则整文件不改并报明确行号提示）**；返回标准 Unified Diff（及可选 Diff 审阅链接） |
| `fs_write_new` | `filePath`, `content`, `overwrite=false` | `readOnlyHint: false, destructiveHint: false` | 创建新文件（默认禁覆盖已有文件） |
| `git_status` | `repoPath` | `readOnlyHint: true` | 返回分支、脏文件状态、ahead/behind |
| `git_diff` | `repoPath`, `filePath?`, `staged=false`, `createReviewLink=true` | `readOnlyHint: true` | 返回标准 Unified Diff + 自动生成 Diff 审阅短链接 |
| `git_log` | `repoPath`, `limit=10` | `readOnlyHint: true` | 返回近期提交历史 |
| `git_checkpoint` | `repoPath`, `label` | `readOnlyHint: false, destructiveHint: false` | 动手前创建安全分支或可恢复快照并返回 `checkpointRef` |
| `git_commit` | `repoPath`, `message`, `paths?` | `readOnlyHint: false, destructiveHint: false` | 硬拦截受保护分支（默认 `main`/`master`）直接提交 |
| `git_rollback` | `repoPath`, `targetRef` | `readOnlyHint: false, destructiveHint: true` | 一键回滚到指定 `checkpointRef` 或还原工作区 |
| `exec_start` | `command`, `cwd`, `waitSec=15` | `readOnlyHint: false, destructiveHint: false` | 校验命令黑名单 + 白名单目录；先同步等待最多 `min(waitSec, 25)` 秒，提前结束直接返回退出码与日志，未结束转后台返回 `jobId` |
| `exec_poll` | `jobId`, `waitSec=5` | `readOnlyHint: true` | 等待最多 5 秒拿最新日志（剥离 ANSI 色码，保留首 8KB + 尾 24KB）及状态 |
| `exec_kill` | `jobId` | `readOnlyHint: false, destructiveHint: true` | 调用 `killProcessTree`（Windows 用 `taskkill /pid <pid> /T /F`）彻底清除进程树 |

### 3.4 Skills 仓库 (`modules/skills/`)
- 解析已导入并启用的 Skill（支持目录型 `SKILL.md` 及单文件 `.md`/`.mdc`），解析 YAML Frontmatter（`name`/`description`/`tags`），索引附属 `references/`、`templates/`。
- 暴露 `skill_list`、`skill_read`、`skill_read_asset`（全标 `readOnlyHint: true`）。访问严格限定在对应已注册 Skill 目录内（独立于 `workspaceRoots`，确保位于 `~/.gemini` 等目录的 Skill 可安全只读）。
- 提供 `buildSkillIndexPrompt(enabledSkillIds, maxChars=3500)` 供 `initialize.instructions` 注入。

### 3.5 外部 MCP 懒加载连接池 (`modules/mcp-pool/`)
- 支持上游 `stdio`（懒加载、闲置自动回收 + Windows 进程树强杀）和 `http`（Streamable HTTP，同时兼容 `url` 与 `serverUrl` 键，支持自定义 `headers`）。
- 命名空间 `{safeServerId}__{rawToolName}`，支持单 Tool 白名单与 `annotationOverrides`（给缺失 `readOnlyHint` 的第三方 MCP 手动补标），完整透传文本与图片 `content`。

### 3.6 全自动本地资产扫描器 (`modules/scanner/`)
**严格只读**，支持 5 个适配器（均可注入根路径方便单测）：
- **Antigravity**：`%USERPROFILE%\.gemini\config\mcp_config.json`（及旧路径 `%USERPROFILE%\.gemini\antigravity\mcp_config.json`）、`<ws>\.agents\mcp_config.json`（`mcpServers`，兼容 `url`/`serverUrl`）；插件目录 `%USERPROFILE%\.gemini\config\plugins\*` 与 `<ws>\.agents\plugins\*` 内捆绑 MCP/Skills；Skills/Rules：`~/.gemini/config/skills/`、`~/.gemini/skills/`、`~/.gemini/antigravity-cli/skills/`、`<ws>/.agents/skills/`、`<ws>/.agents/rules/*.md`、`AGENTS.md`、`GEMINI.md`。
- **VS Code & GitHub Copilot**：`%APPDATA%\Code\User\mcp.json`（含 Insiders）与 `<ws>\.vscode\mcp.json`（顶层键 **`servers`**）；`%USERPROFILE%\.copilot\mcp-config.json` 与 `<ws>\.mcp.json`（顶层键 **`mcpServers`**）；检测 `${input:...}`/`${env:...}` 占位符标红提醒；Skills/Rules：`.github/copilot-instructions.md`、`.github/instructions/*.instructions.md`、`.github/skills/`、`~/.copilot/skills/`。
- **Hermes Agent**：`%LOCALAPPDATA%\hermes\config.yaml` 与 `~/.hermes/config.yaml`（YAML 顶层键 **`mcp_servers`**）；Skills：`%LOCALAPPDATA%\hermes\skills/` 与 `~/.hermes/skills/`。
- **Claude / Cursor**：`%APPDATA%\Claude\claude_desktop_config.json`、`~/.claude.json`、`~/.cursor/mcp.json`、`<ws>/.cursor/mcp.json`、`<ws>/.cursor/rules/*.mdc`、`CLAUDE.md`、`~/.claude/skills/`。
- **Custom**：用户可在控制台通过 Windows 文件夹选择器添加补充扫描目录；只读递归查找常见 MCP 配置文件与 Skills/Markdown 文档。旧版 `mcpConfigFiles` / `skillDirs` 路径继续兼容。

### 3.7 Diff 审阅服务与 `doctor` 体检 (`modules/review/`, `modules/doctor/`)
- **Diff 审阅**：`fs_edit`（开启参数时）和 `git_diff` 生成 32 字节随机 Token 存入 `diff_reviews`（默认 30 分钟过期）。本地 `http://127.0.0.1:3334/#/review/<token>` 随时可用；仅当 `publicDiffReview: true` 时在 Gateway 3333 放行审阅页；若允许公网页点 Commit/Rollback，必须同时满足 `allowReviewActions: true` 且校验 `HUB_MASTER_PASSWORD`。
- **`doctor` 体检**：检查项包括 Node 版本与 SQLite、双端口监听与 3333 隔离性（请求 `/api/admin/overview` 必须 404）、`git`/`rg` 就绪情况、工作区目录有效性、公网 `${HUB_PUBLIC_URL}` 的双路径 PRM / RFC 8414 / `HEAD /mcp` 401 响应、已启用外部 MCP 的探活状态，以及内置 FRPC 的可执行文件与隧道状态。输出结构化绿/黄/红检查报告，支持 CLI (`npm run doctor`) 与 Vue 仪表盘一键调用。

### 3.8 内置 FRPC 进程托管 (`modules/frpc/`)
- **开关来源**：`hub.config.json` 的 `frpc.enabled`（控制台「内置 FRPC」页一键切换），启动时由 `startHub()` 调用 `FrpcSupervisor.applyConfig()`，因此**启用后随主程序启动、随主程序退出**。配置写入后同样立即 apply，无需重启 Hub。
- **凭据隔离**：`FRPC_TOKEN` / `FRPC_TLS_ENABLE` / `FRPC_BIN` / `FRPC_SERVER_ADDR` / `FRPC_SERVER_PORT` 只来自 `.env`；`frpc.token` 不存在于 `hub.config.json` 的任何字段，状态接口只返回 `tokenConfigured: boolean`。
- **配置生成**：`frpc.config.ts` 合并「`hub.config.json` > `.env` > 默认值」，生成 `data/frpc/frpc.toml`（`log.to = "console"` 便于抓日志、`loginFailExit = false` 让 VPS 暂不可达时持续重试），原子写入后先跑 `frpc verify` 再拉起子进程。
- **双端口红线硬拦截**：任何 `localPort = ADMIN_PORT` 的代理在 `resolveFrpcSettings` 与 `PUT /api/admin/frpc/proxies` 两处都被拒绝，用户配置无法绕过。
- **进程生命周期**：`win32` 下统一走 `taskkill /pid <pid> /T /F`（`killProcessTree`）清理整棵进程树，并注册到 `createProcessReaper()` 的 exit hook，Hub 崩溃也不会留僵尸 frpc；异常退出按指数退避（1s→30s）自动重启，运行满 60s 后重置计数。
- **隧道状态取自日志**：存活进程不代表隧道可用，因此从 frpc 自身日志推导 `connected` / `partial` / `retrying` / `conflict`（`port already used`），控制台与 `doctor` 均以此判定，避免「进程绿但隧道断」。同机存在独立部署的 frpc（如 frpmgr，以库形式内嵌因此进程名探测不可见）时，会明确报出端口冲突。
- **管理接口**（仅 Admin 3334）：`GET/PUT /api/admin/frpc`、`PUT /api/admin/frpc/proxies`、`POST /api/admin/frpc/{start,stop,restart,verify}`、`GET|DELETE /api/admin/frpc/logs`（400 行环形缓冲）。
- **内置二进制自检与下载**（`frpc.vendor.ts`）：`GET /api/admin/frpc/bundled` 返回当前 `platform-arch` 目标是否就绪及全部 6 个目标的安装状态；`POST /api/admin/frpc/bundled/download` 把 frpc 直接写入 `server/vendor/frpc/<target>/`（并发同一目标时共享一次下载），`DELETE /api/admin/frpc/bundled/:platform/:arch` 可重装。下载暂存目录为 `<DATA_DIR>/frpc-download/`（**不使用系统临时目录**，避免被杀毒软件静默清理），安装后强制执行 `frpc -v` 冒烟测试 —— 被截断的文件仍保留正确魔数但无法执行，仅校验签名不足以发现，失败即删除并返回 `antivirusSuspect` 供前端提示加白名单。
- **完整连接配置**：除开关外还支持 `auth`（token / OIDC）、`transport`（protocol / proxyURL / tcpMux / 心跳 / poolCount / dialServerTimeout）、`tls`（enable / serverName / mTLS 证书路径 / trustedCaFile / disableCustomTLSFirstByte）、`log`（to / level / maxDays / disablePrintColor）、服务端根级 `user` / `dnsServer` / `udpPacketSize`，以及每条代理的 `bandwidthLimit(Mode)` / `useEncryption` / `useCompression` / `proxyProtocolVersion` 与 http(s) 的 `locations` / `hostHeaderRewrite` / `httpUser` / `requestHeaders` / `responseHeaders`。
- **凭据只存变量名**：`auth.tokenEnv`、`auth.oidc.clientSecretEnv`、代理的 `httpPasswordEnv` 都只是 `.env` 变量名；渲染 `frpc.toml` 时才从 `process.env` 解析真实值，`hub.config.json` 与状态接口永远不会出现明文。
- **旧配置兼容**：首版 FRPC 使用过扁平的 `frpc.transportProtocol`，schema 仍接受该字段并折叠进 `transport.protocol`（显式 `transport.protocol` 优先），下次保存时自动移除 —— 避免老配置文件在升级后启动即崩。
- **字段名逐个实测**：所有生成的 TOML 键都用内置 `frpc 0.61.1` 以 `--strict-config=true` 做过校验（测试覆盖 6 种配置组合），未知字段不可能混入。

---

## 4. `hub.config.json` 配置数据结构
```json
{
  "publicBaseUrl": "https://mcp.your-domain.com",
  "exposeMode": "flat",
  "codingMode": "direct",
  "activeProfile": "coding",
  "publicDiffReview": false,
  "allowReviewActions": false,
  "workspaceRoots": ["D:\\Projects\\demo-repo"],
  "protectedBranches": ["main", "master"],
  "blockedCommandPatterns": [
    "rm\\s+-rf\\s+[\\/\\\\]",
    "format\\s+[a-z]:",
    "shutdown",
    "git\\s+push\\s+.*--force"
  ],
  "customScanPaths": {
    "scanDirs": [],
    "mcpConfigFiles": [],
    "skillDirs": []
  },
  "profiles": {
    "coding": {
      "label": "代码开发与测试",
      "codingMode": "direct",
      "enabledBuiltinTools": [
        "fs_list", "fs_read", "fs_batch_read", "fs_search", "fs_edit", "fs_write_new",
        "git_status", "git_diff", "git_log", "git_checkpoint", "git_commit", "git_rollback",
        "exec_start", "exec_poll", "exec_kill",
        "skill_list", "skill_read", "skill_read_asset"
      ],
      "enabledMcpServers": {},
      "enabledSkills": []
    }
  },
  "externalMcps": {},
    "skills": {},
    "frpc": {
      "enabled": false,
      "binaryPath": "",
      "serverAddr": "",
      "serverPort": 0,
      "user": "",
      "dnsServer": "",
      "udpPacketSize": 0,
      "configPath": "",
      "autoRestart": true,
      "strictConfig": false,
      "auth": {
        "method": "token",
        "tokenEnv": "FRPC_TOKEN",
        "oidc": {
          "clientID": "",
          "clientSecretEnv": "FRPC_OIDC_CLIENT_SECRET",
          "audience": "",
          "tokenEndpointURL": ""
        },
        "additionalScopes": []
      },
      "transport": {
        "protocol": "tcp",
        "proxyURL": "socks5://127.0.0.1:10808",
        "tcpMux": true,
        "heartbeatInterval": 0,
        "heartbeatTimeout": 0,
        "poolCount": 0,
        "dialServerTimeout": 0
      },
      "tls": {
        "enable": true,
        "serverName": "",
        "certFile": "",
        "keyFile": "",
        "trustedCaFile": "",
        "disableCustomTLSFirstByte": false
      },
      "log": { "to": "console", "level": "info", "maxDays": 3, "disablePrintColor": false },
      "proxies": [
        {
          "name": "super-mcp-hub",
          "type": "tcp",
          "localIP": "127.0.0.1",
          "remotePort": 13333,
          "customDomains": [],
          "enabled": true
        }
      ]
    }
}
```
> 注：`profiles[name].codingMode` 为可选覆盖字段（`"direct" | "handoff"`），不填时继承顶层 `codingMode`（默认 `"direct"`）。
  >
  > 注：`frpc` 整块可省略——缺失时按默认值补全（`enabled: false` + 一条 `super-mcp-hub` 代理），旧配置文件无需迁移。`frpc.proxies[].localPort` 省略即绑定当前 `GATEWAY_PORT`，因此改端口不会留下过期副本；`auth.token` 永不在此出现，只来自 `.env` 的 `FRPC_TOKEN`。
>
> 注：`frpc.proxies[].enabled: false` 会让该条代理保留在配置里但不写入 `frpc.toml`；任何 `localPort` 等于 `ADMIN_PORT` 的条目在保存与启动两处都会被拒绝。
  >
  > 注：首版的扁平字段 `frpc.transportProtocol` 仍被接受（折叠进 `transport.protocol`，显式值优先），下次保存时自动移除。