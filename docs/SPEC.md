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
│       │   │   └── doctor.service.ts  # 系统/端口隔离/公网 HTTPS/OAuth/工具/MCP 一键体检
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
- **`doctor` 体检**：检查项包括 Node 版本与 SQLite、双端口监听与 3333 隔离性（请求 `/api/admin/overview` 必须 404）、`git`/`rg` 就绪情况、工作区目录有效性、公网 `${HUB_PUBLIC_URL}` 的双路径 PRM / RFC 8414 / `HEAD /mcp` 401 响应、以及已启用外部 MCP 的探活状态。输出结构化绿/黄/红检查报告，支持 CLI (`npm run doctor`) 与 Vue 仪表盘一键调用。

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
  "skills": {}
}
```
> 注：`profiles[name].codingMode` 为可选覆盖字段（`"direct" | "handoff"`），不填时继承顶层 `codingMode`（默认 `"direct"`）。