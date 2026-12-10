# Super MCP Hub

运行在 Windows 10/11 本机的个人**超级 MCP 聚合总控台、远程开发底座与 Vue 3 可视化管理控制台**，通过 **FRP + VPS Nginx**（或 Cloudflare Tunnel）安全暴露给 **Gemini Remote MCP**。

## 核心能力

- **双端口物理隔离**：
  - **Gateway (`127.0.0.1:3333`)**：唯一对外经 FRP 映射的入口，仅开放 `/.well-known/*`、`/oauth/*`、`/mcp`、`/health`（以及显式开启 `publicDiffReview` 时的 `/review/:token` 与 `/api/review/:token*`），绝对禁止挂载 `/api/admin/*`。
  - **Admin (`127.0.0.1:3334`)**：仅监听本机回环，承载 `/api/admin/*` 与 Vue 3 可视化控制台，永不对外暴露。
- **符合 Google 规范的 OAuth 2.1 + DCR**：同时支持 **RFC 7591 动态客户端注册 (DCR)** 与 `.env` 预注册静态客户端，强制 PKCE `S256`、Google 官方回调域名白名单，刷新令牌遵循 Google Persistent Linking **不轮换 `refresh_token`**。
- **远程开发底座 + 安全沙箱**：提供批量读文件 (`fs_batch_read`)、内联读图 (`fs_read`)、单文件多处原子补丁 (`fs_edit`)、受控 Git 快照/提交/回滚 (`git_*`，保护分支硬拦截) 与混合同步/异步终端 (`exec_*`，Windows `taskkill /T /F` 进程树清理)；路径全经 `realpath` 沙箱与凭据目录硬黑名单保护。
- **全机 AI 资产只读扫描**：一键只读扫描本机 Antigravity、VS Code / GitHub Copilot、Copilot CLI、Hermes Agent、Claude Desktop/Code、Cursor 的 MCP 与 Skills/Rules，非破坏导入并按 Profile 与单 Tool 粒度控制暴露（支持 `flat` 扁平与 `meta` 动态路由双模式，以及默认 `direct` 直改 / `handoff` 接力双协作模式）。
- **左右分栏 Diff 审阅 + 一键体检**：内置 `diff2html` 可视化审阅页（支持一键 Commit / Rollback）与 `npm run doctor` 全链路体检。
- **内置 FRPC 托管（自带可执行文件）**：项目直接打包 `win32 / linux / darwin` 各架构的 `frpc`，运行时按 `process.platform` + `process.arch` 自动选中，无需本机安装 FRP。控制台一个开关即可让 Hub 托管隧道 —— 随主程序启动/退出、自动生成并校验 `frpc.toml`、异常退出指数退避重启、Windows 进程树强杀清理，并从 frpc 自身日志判定隧道是「已连通 / 登录重试中 / 端口冲突」。

---

## 环境要求

- **操作系统**：Windows 10 / 11（PowerShell 5.1+）
- **Node.js**：`>= 22.13.0` LTS（使用内置 `node:sqlite`，免 `node-gyp` 编译）
- **推荐 CLI**：`git`（必需，用于 Git 工具与 Diff 审阅提交）、`rg` / ripgrep（可选，无 `rg` 时 `fs_search` 自动降级纯 Node 搜索）

---

## 极速上手（Windows）

### 1. 安装依赖并生成密钥

```powershell
# 1. 安装 server 与 web 工作区依赖
npm install

# 2. 生成高强度随机 OAUTH_CLIENT_ID、OAUTH_CLIENT_SECRET 与 HUB_MASTER_PASSWORD 写入 .env
#    （若 .env 已存在默认不覆盖，避免误清现有授权；强制重生成请加 -Force）
.\scripts\gen-secrets.ps1
```

打开根目录 `.env`，将 `HUB_PUBLIC_URL` 修改为你计划绑定给 Gemini 的公网 HTTPS 域名（**末尾不要带 `/`**）：

```dotenv
HUB_PUBLIC_URL=https://mcp.your-domain.com
```

> **安全提醒**：`.env` 已被 `.gitignore` 忽略，凭据与主密码仅保存在 `.env` 中，绝不会写入 `config/hub.config.json` 或回传给前端，也切勿提交到 Git。

### 2. 一键构建并启动双端口服务

```powershell
.\scripts\start-windows.ps1
```

脚本会自动校验 Node 版本（`>= 22.13`），并在构建产物缺失或源文件比产物更新时重建 `server/dist` 与 `web/dist`，然后启动双端口服务并输出管理控制台地址：

- **本机管理控制台（仅本机）**：`http://127.0.0.1:3334`
- **本地 MCP 网关（供 FRP 映射）**：`http://127.0.0.1:3333`

通常同步代码后直接运行脚本即可自动重建过期产物；如需无条件重新编译前端与后端：

```powershell
.\scripts\start-windows.ps1 -Rebuild
```

### 3. 在本地控制台完成首配

浏览器打开 **`http://127.0.0.1:3334`**（开发调试前端时可另开 `npm run dev --workspace web`）：

1. **安全策略**：在 `workspaceRoots` 中添加允许 Gemini 读写的本地项目根目录；确认协作模式为默认的 **`direct`（Gemini 直接修改代码）**。
2. **本地资产扫描**：点击「一键扫描」，按 Antigravity / VS Code / Copilot / Hermes / Claude / Cursor 分标签勾选需要导入的外部 MCP 与 Skills（严格只读扫描，绝不修改原工具配置）。
3. **暴露开关矩阵**：为当前 Profile 勾选要暴露的内置工具、外部 MCP（支持展开到单 Tool 粒度及覆写 `readOnlyHint`）与 Skills。若启用工具总数超过 25–30 个，建议一键切换为 `meta` 模式。
4. **内置 FRPC（可选）**：如果想让 Hub 自己托管 FRP 隧道，先在 `.env` 填好 `FRPC_BIN` / `FRPC_SERVER_ADDR` / `FRPC_SERVER_PORT` / `FRPC_TOKEN`，再到「内置 FRPC」页打开总开关即可随主程序启停。
5. **仪表盘**：点击「一键体检 (Doctor)」核查系统状态；顶栏支持快速切换 Profile / `flat|meta` / `direct|handoff`；必要时可点击红色按钮「紧急吊销全部授权」。

---

## `npm run doctor` 一键体检用法

服务启动后，在仓库根目录运行：

```powershell
# 完整体检（含 Node/SQLite、双端口与 3333 隔离、git/rg、工作区、公网 HTTPS/OAuth、已启用外部 MCP 探活）
npm run doctor

# 离线/内网环境跳过公网 HTTPS 探测
npm run doctor -- --offline

# 关闭终端彩色输出（适合日志重定向或 CI）
npm run doctor -- --no-color
```

体检检查项说明：

| 检查项 ID | 核查内容 |
| :--- | :--- |
| `node` | Node.js 版本 `>= 22.13` |
| `sqlite` | `data/hub.sqlite` 5 张核心表结构完整性与可写性 |
| `ports` | Gateway (`3333`) 与 Admin (`3334`) 监听状态，且请求 `3333 /api/admin/overview` 必须返回 `404` |
| `tools` | `git`（必需）与 `rg`（推荐）可用性 |
| `workspaces` / `git-repos` | `workspaceRoots` 目录存在性及是否已初始化为 Git 仓库 |
| `public-https` | 公网 `${HUB_PUBLIC_URL}` 的双路径 PRM (`/.well-known/oauth-protected-resource` 与 `/mcp`)、RFC 8414 元数据返回 `200`，以及 `HEAD /mcp` 未鉴权返回 `401` + `WWW-Authenticate: Bearer` |
| `external-mcps` | 当前 Profile 已启用的外部 MCP 懒加载探活连通性与工具数 |
| `frpc` | 内置 FRPC 状态：开关关闭时直接 `pass`；开启时校验 frpc 可执行文件、服务器地址，并根据 frpc 日志判定「已连通 / 登录重试中 / 端口冲突 / 进程异常」 |

---

## 公网穿透配置

> **铁律：仅允许映射 Gateway 端口 `3333`，绝对禁止将 Admin 端口 `3334` 暴露到公网！**

### 方案 A（主推）：FRP + VPS Nginx

#### 0. 懒人模式：内置 FRPC（Hub 自己托管隧道，且自带 frpc 二进制）

「内置」是字面意义上的内置 —— **项目里直接打包了各平台的 `frpc` 可执行文件**，无需你本机安装：

```text
server/vendor/frpc/
├── win32-x64/frpc.exe
├── win32-arm64/frpc.exe
├── linux-x64/frpc
├── linux-arm64/frpc
├── darwin-arm64/frpc
└── darwin-x64/frpc
```

运行时按 **`process.platform` + `process.arch`** 自动选中对应目录，所以同一份代码在 Windows（`.exe`）、Linux、macOS 上都能直接跑，不做任何 OS 嗅探魔法。

**打开「内置 FRPC」页面即可自检**：顶部「内置 frpc 自检」会显示当前系统需要的目标目录是否就绪；缺失时点「下载当前平台」按钮，程序会把 frpc 直接下载并安装进 `server/vendor/frpc/<target>/`，然后立刻可用（开关已开则自动接上启动）。

也可以用命令行预置：

```powershell
npm run frpc:fetch        # 只下载当前平台的 frpc
npm run frpc:fetch:all    # 下载全部 6 个平台（约 86 MB）
```

> 二进制不入库（`.gitignore` 已排除 `server/vendor/frpc/**/*`，仅保留 `.gitkeep`），由页面按钮或上面的命令按需下载 —— 与 `node_modules` 同理。

#### ⚠️ 杀毒软件会拦下载（实测踩过）

部分杀毒软件（含 Windows Defender 的某些启发式规则）会把 `frpc` 判定为风险程序并隔离下载文件。程序的应对：

| 机制 | 说明 |
| :--- | :--- |
| 下载目录在项目内 | 落在 `data/frpc-download/`（可加入白名单），**不再使用系统临时目录** —— 临时目录常被安全软件静默清空，导致解压中途失败。 |
| 安装后强制冒烟测试 | 复制到 vendor 后立即执行 `frpc -v`。**仅校验签名不够**：被截断的文件仍保留正确魔数，但无法执行。失败即删除并报错。 |
| 明确报「疑似杀毒拦截」 | 解压/写入/执行失败时会返回 `antivirusSuspect: true`，页面直接列出需要加白名单的两个目录并提供复制按钮。 |

遇到拦截时，把页面提示的 `data/frpc-download` 与 `server/vendor/frpc` 加入杀毒白名单，再点一次下载即可。

然后在 `.env` 填 `FRPC_SERVER_ADDR`、`FRPC_SERVER_PORT`、`FRPC_TOKEN`（**`FRPC_BIN` 留空**即用内置版本），再打开控制台 **`http://127.0.0.1:3334/#/frpc`** 的总开关。

打开后 `frpc` 会**随主程序启动、随主程序退出**：Hub 自动生成 `data/frpc/frpc.toml`（含凭据注入）、先跑 `frpc verify` 再拉起子进程，并在异常退出时按指数退避自动重启。停止时用 `taskkill /T /F` 杀掉整棵进程树，不会留僵尸进程。

需要知道的几个设计点：

| 行为 | 说明 |
| :--- | :--- |
| 内置优先 | 未配置 `FRPC_BIN` / `binaryPath` 时**永远**使用内置版本；显式填写才会覆盖，并在界面提示「当前使用外部 frpc」。 |
| 按平台自动选 | 只依赖 `process.platform` + `process.arch`；`win32-x64`、`linux-arm64`、`darwin-arm64` 等都各自独立，互不干扰。 |
| 自检 + 按钮下载 | 页面顶部走 `GET /api/admin/frpc/bundled` 自检；缺失时 `POST /api/admin/frpc/bundled/download` 直接装进 vendor 目录，无需手工解压。 |
| 配置分 5 个标签页 | 「基础 / 认证 / 传输·代理 / TLS / 日志」，覆盖 `frpc` 的连接、鉴权、上游代理、证书与日志全部常用项。 |
| 上游代理一键 v2rayN | 「传输 / 代理」页的「v2rayN 默认」按钮填入 `socks5://127.0.0.1:10808`（v2rayN / v2rayA 的默认 SOCKS 入站，HTTP 入站通常为 `10809`）。 |

#### 可配置项一览

| 分组 | 字段 |
| :--- | :--- |
| 基础 | `serverAddr`、`serverPort`、`user`、`dnsServer`、`udpPacketSize`、`binaryPath`、`autoRestart`、`strictConfig` |
| 认证 | `auth.method`（`token` / `oidc`）、`auth.tokenEnv`、`auth.oidc.{clientID,clientSecretEnv,audience,tokenEndpointURL}`、`auth.additionalScopes` |
| 传输 / 代理 | `transport.protocol`、`transport.proxyURL`、`transport.tcpMux`、`heartbeatInterval`、`heartbeatTimeout`、`poolCount`、`dialServerTimeout` |
| TLS | `tls.enable`、`tls.serverName`、`tls.certFile`、`tls.keyFile`、`tls.trustedCaFile`、`tls.disableCustomTLSFirstByte` |
| 日志 | `log.to`、`log.level`、`log.maxDays`、`log.disablePrintColor` |
| 每条代理 | `bandwidthLimit`、`bandwidthLimitMode`、`useEncryption`、`useCompression`、`proxyProtocolVersion`；http/https 额外支持 `locations`、`hostHeaderRewrite`、`httpUser`、`httpPasswordEnv`、`requestHeaders`、`responseHeaders` |

> **代理密码同样只放在 `.env`**：`httpPasswordEnv` 填的是变量名，值不会被写入 `hub.config.json`，也不会回传浏览器。

> **`transport.proxyURL` 的作用**：让 `frpc` 先经由本机代理去连接 VPS 的 `frps`（适用于 VPS 被墙或需要统一出口的场景）。它只影响**控制连接与隧道流量**，不影响 Hub 自身的出站请求。
| `loginFailExit = false` | VPS 暂时不可达时 frpc 会持续重试，而不是首次登录失败就永久退出。 |
| 隧道状态取自日志 | 「进程存活」不等于「隧道连通」。控制台从 frpc 自己的日志里读取 `login to server success` / `start proxy success` / `port already used`，因此会区分 **已连通 / 部分代理失败 / 端口冲突 / 登录重试中**。 |
| Admin 端口硬拦截 | 任何 `localPort = 3334` 的代理在保存时直接 `400` 拒绝，双端口隔离红线不由用户配置决定。 |
| 凭据只在 `.env` | `FRPC_TOKEN` / `FRPC_TLS_ENABLE` 永不写入 `hub.config.json`，也不会回传浏览器；控制台只显示「已配置 / 未配置」。 |
| `strictConfig` 默认关闭 | 带工具专属段（如 frpmgr 自动写入的 `[frpmgr]`）的配置在严格模式下会被 `frpc verify` 判为未知字段。 |

> **⚠️ 与已独立部署的 frpc（如 frpmgr / Frpc-Desktop）并存**
> FRP 服务器对同一个 `remotePort` 只允许一个客户端注册。如果本机已经有独立 frpc 映射了 `13333`，内置 FRPC 会登录成功但代理注册失败，控制台会明确显示 **「端口冲突 / port already used」**。此时请二选一：
> - 停掉独立 frpc，只让内置 FRPC 负责该隧道；或
> - 给内置 FRPC 换一个 `remotePort`（并同步修改 VPS Nginx 的 `proxy_pass`）。
>
> 注意 frpmgr 是以**库的形式内嵌** frpc 的，`tasklist` 里只能看到 `frpmgr.exe`，因此「进程名探测」不会命中它 —— 端口冲突会由上面那行日志如实暴露出来。

#### 1. 本机 `frpc.toml`（手工维护模式）

如果更愿意自己管理 frpc（例如继续用 frpmgr），把它配成仅转发 `127.0.0.1:3333` 到 VPS 的本地回环端口（例如 `13333`）：

```toml
serverAddr = "your.vps.ip"
serverPort = 7000

auth.method = "token"
auth.token = "your-strong-frp-token"

[[proxies]]
name = "super-mcp-hub"
type = "tcp"
localIP = "127.0.0.1"
localPort = 3333
remotePort = 13333
```

> 建议 VPS 端 `frps.toml` 与防火墙禁止外网直接访问 `13333`，仅允许本机 Nginx 反代连接 `127.0.0.1:13333`。

#### 2. VPS Nginx 反向代理模板

> **Cloudflare DNS 重要提醒**：若你的域名托管在 Cloudflare，请务必将 `mcp.your-domain.com` 的 DNS 记录设为 **「仅 DNS / 灰云（DNS only）」**！开启橙云代理容易触发 Cloudflare WAF / Bot Fight Mode 拦截 Google OAuth 与 MCP 请求，或引发缓冲/超时异常。

```nginx
server {
    listen 443 ssl http2;
    server_name mcp.your-domain.com;

    ssl_certificate     /etc/letsencrypt/live/mcp.your-domain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/mcp.your-domain.com/privkey.pem;

    # 仅放行 OAuth 元数据、授权/令牌端点、Streamable HTTP /mcp 与 /health
    location ~ ^/(\.well-known/|oauth/|mcp$|health$) {
        proxy_pass http://127.0.0.1:13333;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;

        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }

    # 如需在手机/公网查看 Diff 审阅页，再取消下方注释，并在本地控制台开启 publicDiffReview
    # location ~ ^/(review/|api/review/) {
    #     proxy_pass http://127.0.0.1:13333;
    #     proxy_http_version 1.1;
    #     proxy_set_header Host $host;
    #     proxy_set_header X-Forwarded-Proto https;
    #     proxy_buffering off;
    # }

    # 其余路径一律 404，杜绝探测与越权
    location / {
        return 404;
    }
}
```

配置完成后重载 Nginx，并在本机执行 `npm run doctor` 确认 `public-https` 变为绿色 `PASS`。

### 方案 B（备选）：Cloudflare Tunnel (`cloudflared`)

如果暂不使用自建 VPS，可通过 Cloudflare Tunnel 直接将公网域名指向 `http://127.0.0.1:3333`：

1. 隧道目标仅配置 `service: http://127.0.0.1:3333`（**严禁**配置 `3334`）。
2. 为 `mcp.your-domain.com` 的 `/.well-known/*`、`/oauth/*`、`/mcp` 添加 **WAF Skip 规则**，关闭 **Bot Fight Mode / Managed Challenge / Browser Integrity Check**，防止 Google 后端回调与 MCP JSON-RPC 请求被质询拦截。
3. 确认 Cloudflare SSL/TLS 模式为 Full / Full (Strict)，并在配置完成后运行 `npm run doctor` 验证 `PRM`、`RFC8414` 与 `HEAD /mcp` 均返回预期响应。

---

## 绑定 Gemini App（双方案）

在 Gemini 中打开 **关联应用（Connected Apps） → `+ 自定义`**：

1. **MCP 服务器网址**：填写 `https://mcp.your-domain.com/mcp`（**末尾不要带 `/`**）
2. **其他设置（以下二选一）**：
   - **方案 1：DCR 自动注册（推荐，最省事）**
     - **客户端 ID** 与 **客户端密钥** **全部留空**。
     - Gemini 会自动发现 `/.well-known/oauth-authorization-server` 中的 `registration_endpoint` (`POST /oauth/register`) 完成动态注册。
   - **方案 2：预注册静态凭据**
     - 手动填入 `.env` 中的 `OAUTH_CLIENT_ID` 和 `OAUTH_CLIENT_SECRET`。
3. 点击 **「下一步」** → 浏览器跳转到你的授权确认页 → 输入 `.env` 中的 `HUB_MASTER_PASSWORD` → 点击 **「确认授权」** 即完成绑定。

---

## 常见问题排错

### 1. 重绑或新建测试连接器时持续报 `401 Unauthorized`（Google 同域名坑）
Google Connected Apps **按域名维度缓存并绑定 OAuth 连接器**。切勿在同一个 `mcp.your-domain.com` 下同时创建两个自定义应用，也不要覆盖了凭据却保留旧连接器。
- **解决**：先在 Gemini 中**删除旧的自定义应用**，必要时在本地控制台点击「紧急吊销全部授权」（勾选清理 DCR 客户端），再重新添加绑定。

### 2. `npm run doctor` 提示 `public-https` 失败或超时
- 确认 `.\scripts\start-windows.ps1` 与 `frpc` 均在运行。
- 确认 `.env` 中 `HUB_PUBLIC_URL` 与实际 HTTPS 域名完全一致且末尾无 `/`。
- 若使用 FRP + VPS Nginx + Cloudflare DNS，确认 DNS 记录已切为**灰云（仅 DNS）**，且 Nginx `location` 放行了 `/.well-known/`、`oauth/`、`mcp`、`health`。

### 3. Gemini 调用 `fs_read` / `git_status` / `exec_start` 报 `Access denied`
- 检查是否在本地控制台「安全策略」中把目标仓库目录加入了 `workspaceRoots`。
- 凭据硬黑名单（`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、`~/.docker`、`~/.config/gh`、`~/.gemini` 以及 Hub 自身的 `.env`、`config/`、`data/`）永远不可通过 `fs_*`/`git_*`/`exec_*` 访问；若需读取 `~/.gemini` 下的 Skill，请通过「本地资产扫描」导入后使用 `skill_read` / `skill_read_asset`。

### 4. `git_commit` 或 Diff 审阅页提交被 `403 Blocked` 拦截
- 默认 `protectedBranches` 包含 `main` 与 `master`，禁止直接提交。请先切到特性分支（例如 `feat/xxx`）后再提交。

### 5. 外部 MCP 显示占位符无法导入
- VS Code / Copilot 等配置中的 `${input:...}` / `${env:...}` 占位符会被扫描器自动标红。请在「本地资产扫描」导入弹窗中填入对应值，或先在 `.env` / 系统环境变量中配置后再导入。

---

## 常用开发与验证命令

```powershell
npm run typecheck   # 后端 tsc + 前端 vue-tsc 类型检查
npm run build       # 编译 server/dist 与 web/dist
npm test            # 运行全部单元测试与 Phase 7 端到端回归测试
npm run doctor      # 运行全链路健康体检
```
