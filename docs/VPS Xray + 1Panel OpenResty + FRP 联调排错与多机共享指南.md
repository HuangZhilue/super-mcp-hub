# VPS Xray + 1Panel OpenResty + FRP 联调排错与多机共享指南

本文沉淀自真实生产环境踩坑与排错实践，供后续自己或他人部署、分发与运维 **Super MCP Hub** 时参考。

---

## 一、多电脑自用 / 分发给其他人：为什么用「子域名」而不是「子路径」

很多同学会把一套 VPS + FRP 同时服务多台电脑，容易想到在同一域名下用**子路径**区分：
- ❌ `https://mcp.your-domain.com/mcp`（主力电脑）
- ❌ `https://mcp.your-domain.com/mcp-home`（家里/租房电脑）
- ❌ `https://mcp.your-domain.com/mcp-alice`（朋友/同事电脑）

**实操结论：同域子路径方案不可取，极易踩坑；请改用独立「子域名」。**

### 1. 为什么「同域子路径」会踩坑？
1. **Google Connected Apps 同域名缓存陷阱**（见 [README.md](../README.md)）：Google 按**域名维度**缓存并绑定 OAuth 客户端与凭据。如果同一个 Google 账号在同一域名下同时绑定两个不同实例的 Hub（两套 `hub.sqlite` / DCR 客户端），极易触发凭据冲突与持续 `401 Unauthorized`。
2. **MCP OAuth 元数据路径规范限制（RFC 9728 / RFC 8414）**：`/.well-known/oauth-protected-resource` 与 `/.well-known/oauth-authorization-server` 默认位于域名根路径下，同一域名下无法干净地为多套独立实例分别托管各自独立的授权元数据。
3. **当前 Hub 代码按“根路径独占”实现**：
   - `requireBearerAuth` 返回的 `WWW-Authenticate` 与 `/.well-known/*` 元数据路径按 `${HUB_PUBLIC_URL}` 根路径拼接；
   - OAuth 授权确认页表单写死 `action="/oauth/authorize"`，公网 Diff 审阅页写死 `fetch('/api/review/...')`，Gateway 白名单也按固定根前缀拦截。

### 2. 推荐方案：独立子域名 + 多端口 FRP（零代码改动）

| 实例 | Gemini 绑定的 MCP 地址 | VPS OpenResty 反代目标 | 对应电脑 FRP 端口 |
| :--- | :--- | :--- | :--- |
| 公司主力 | `https://mcp.your-domain.com/mcp` | `http://127.0.0.1:13333` | `remotePort = 13333` → `127.0.0.1:3333` |
| 租房电脑 | `https://home.mcp.your-domain.com/mcp` | `http://127.0.0.1:13334` | `remotePort = 13334` → `127.0.0.1:3333` |
| 其他人 A | `https://alice.mcp.your-domain.com/mcp` | `http://127.0.0.1:13335` | `remotePort = 13335` → `127.0.0.1:3333` |

> **小技巧**：优先使用多级子域名（如 `home.mcp.your-domain.com`、`alice.mcp.your-domain.com`），在 Cloudflare DNS 中只需一条 `*.mcp` 泛解析（务必保持**灰云 DNS Only**）和一张 `*.mcp.your-domain.com` 通配符 SSL 证书即可无限扩展，无需每次改 DNS 或重签证书。

### 3. 复制给另一台电脑 / 其他人时的两条安全红线
1. **绝对不要整包直接拷贝运行目录**，分发前务必剔除个人敏感与运行态文件：
   - ❌ `.env`（含 `HUB_MASTER_PASSWORD`、`OAUTH_CLIENT_SECRET`）
   - ❌ `data/`（含 `hub.sqlite`，内有已签发 Token、DCR 客户端与审计日志）
   - ❌ `config/hub.config.json`（含本机工作区路径、个人外部 MCP 与环境变量密钥）
   - ❌ `logs/`、`node_modules/`
   - 对方仅获取干净源码后执行：
     ```powershell
     npm install
     .\scripts\gen-secrets.ps1 -PublicUrl "https://alice.mcp.your-domain.com"
     .\scripts\start-windows.ps1
     ```
2. **不要把同一个 `frps` 的 `auth.token` 直接共享给外部他人**：
   - 标准 `frps` 对同一个 `auth.token` 下的客户端不做代理归属隔离，其他人若填写相同的代理 `name` 或 `remotePort`，可能顶掉甚至劫持你的主力入口流量。
   - **自己两台电脑共用**：务必使用不同的代理 `name`（如 `super-mcp-hub-home`）和不同的 `remotePort`（如 `13334`）。
   - **给其他人使用**：建议在 VPS 上另起隔离的 `frps` 实例（独立端口 + 独立 `token` + 限制 `allowPorts`），或干脆让对方本机使用免费且互相完全隔离的 **Cloudflare Tunnel（`cloudflared`）**。

---

## 二、审计日志真实 IP 仍显示 `127.0.0.1` 的排查方法

Hub 网关已设置 `app.set('trust proxy', 'loopback')`（见 `server/src/index.ts`），当请求携带非回环地址的 `X-Forwarded-For` 时会自动提取真实客户端 IP。

如果 **1Panel / OpenResty 反代规则里明明已经配置了**：
```nginx
proxy_set_header X-Real-IP $remote_addr;
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
```
但 Hub 审计日志依然显示 `127.0.0.1`，可按下面方法 **10 秒定位**：

### 直接查看 VPS 上该站点的 OpenResty 访问日志
```bash
tail -n 20 /www/sites/<你的域名>/log/access.log
```
1. **日志第一列显示 Google 公网 IP，但 Hub 还是 `127.0.0.1`**：
   - 说明 OpenResty 拿到了真实 IP，但请求在站点主配置中被优先级更高的 `location` 规则截胡（未走到含 `X-Forwarded-For` 的 `location` 块），或修改配置后尚未成功 reload，或中间经过了未透传 HTTP 头的代理层。
2. **日志第一列就已经显示 `127.0.0.1`**：
   - 说明 **443 端口在到达 OpenResty 之前，已经被另一层本机服务（例如 Xray REALITY、HAProxy、SNI 分流等）接管并本地回环转发给 OpenResty（如 `127.0.0.1:8443`）**。
   - 因为前置层没有传递 PROXY protocol（例如 Xray REALITY 的 `xver = 0`），OpenResty 看到的 `$remote_addr` 本身就是 `127.0.0.1`，于是 `$proxy_add_x_forwarded_for` 也就只写入了 `127.0.0.1`。

---

## 三、事故复盘与急救手册：Xray REALITY (`443`) + OpenResty (`8443`) 修改 `xver` / `proxy_protocol` 导致访问中断

### 1. 故障原因与重要提醒
很多 VPS 部署结构是：
```text
公网 443 (Xray REALITY, target=127.0.0.1:8443, xver=0)
  └── 回落流量 → 127.0.0.1:8443 (1Panel OpenResty)
                     ├── mcp.your-domain.com → 127.0.0.1:13333 (FRP → 本机 Hub)
                     └── panel.your-domain.com → 127.0.0.1:54321 (3x-ui 面板等其他站点)
```
**千万注意以下两个关键特性：**
1. **`xver`（Xray 侧）与 `proxy_protocol`（OpenResty 8443 侧）必须严格同时成对开启或关闭**；只要有一边开了而另一边没开，OpenResty 收到 PROXY protocol 头后就会因 TLS 握手字节流错乱直接断连，浏览器报 **`ERR_SSL_PROTOCOL_ERROR`**。
2. **在 Nginx / OpenResty 中，`proxy_protocol` 是端口（Socket）级属性，作用于整个 `127.0.0.1:8443` 端口**：
   - 如果 `8443` 上同时挂了 `mcp` 域名、主站域名、甚至 **Xray 面板自己的反代域名**，只给其中某一个站点的 `listen 127.0.0.1:8443 ssl` 加 `proxy_protocol` 会导致同端口其他站点握手失败或 `openresty -t` 重载失败。
   - 一旦面板反代域名也走 `443 -> 8443`，就会把面板网页本身一起锁在外面，无法直接在浏览器里把 `xver` 改回去。

### 2. 架构建议（稳妥优先）
- 若 `443 -> 8443` 是线上稳定复用通道且挂载了多个网站/面板，**建议保持 Xray `xver = 0` 不动回落层**。此时 Hub 的 OAuth、DCR、所有 MCP 工具功能 100% 正常，唯一区别仅是审计日志来源 IP 显示 `127.0.0.1`。
- 若确实需要真实 IP 且仅影响单个站点：要么确保同 `8443` 端口下**所有站点**统一做好预备配置并保留 SSH 应急通道后再切换，要么将该域名单独改走 `cloudflared`（Cloudflare Tunnel）。

---

### 3. 万一改完 `xver` 后面板和代理都打不开：5 分钟急救恢复步骤

> 前提：443/HTTPS 失效**不影响**服务器 SSH（22 端口）及 1Panel 管理面板（独立管理端口）。

#### 第 1 步：恢复 OpenResty 的 `127.0.0.1:8443` 配置
如果之前在 1Panel「网站」配置文件中加过 `proxy_protocol`、`set_real_ip_from`、`real_ip_header`，先把它们全部删掉，改回原来的 `listen 127.0.0.1:8443 ssl ;` 并保存重载。

#### 第 2 步：查明面板本地监听端口
通过 **1Panel 网页终端** 或 **SSH 终端** 登录 VPS，执行：
```bash
ss -tlnp | grep -E "x-ui|xray"
```
记下面板进程（如 `xray-ui`）监听的回环端口（例如 `127.0.0.1:54321`）。

#### 第 3 步：通过 SSH「本地端口转发」进面板改回 `xver = 0`（推荐，安全零风险）

> ⚠️ **SSH 客户端高频踩坑提醒**（以 FinalShell 等图形客户端为例）：
> 新建 SSH 隧道时，类型**务必选择「本地」（Local / `-L`）**，千万不要选「远程」（Remote / `-R`）！选成「远程」不会在 Windows 本机开端口，浏览器访问会直接报 `127.0.0.1 拒绝了我们的连接请求 (ERR_CONNECTION_REFUSED)`。

- **命令行方式**（在本机 Windows PowerShell 执行，按实际面板端口替换 `54321`）：
  ```powershell
  ssh -L 15432:127.0.0.1:54321 root@<你的VPS_IP>
  ```
- **FinalShell 等图形 SSH 客户端设置**：
  - 类型：`本地`
  - 监听端口：`15432`（本地电脑端口，建议避开常用端口）
  - 绑定 IP：`127.0.0.1`
  - 目标地址：`127.0.0.1`
  - 目标端口：`54321`（VPS 上查到的面板实际端口）
  - **保存配置后，必须关闭当前 SSH 标签页并重新连接一次，隧道才会建立！**

连上后，在本机浏览器访问 `http://127.0.0.1:15432/<面板根路径>`（若面板自身开启了 TLS 则改用 `https://`），登录面板把 `443` 入站的 `xver` 改回 **`0`** 并保存，代理与原反代网站立即恢复。

#### 第 4 步（兜底方案）：直接通过 SQLite 数据库改回 `xver = 0`
如果忘记面板路径或无法打开网页，也可在 VPS 终端先查找数据库路径并备份后修复：
```bash
# 1. 查找数据库文件与服务名
find /etc /usr/local /opt -maxdepth 3 -name "*.db" 2>/dev/null
systemctl list-units --type=service | grep -iE "x-ui|xray"

# 2. 备份并重置 realitySettings.xver 为 0（按实际路径替换 DB_PATH）
DB_PATH="/etc/x-ui/x-ui.db"
cp "$DB_PATH" "${DB_PATH}.bak.$(date +%s)"

python3 - "$DB_PATH" << 'EOF'
import json, sqlite3, sys

conn = sqlite3.connect(sys.argv[1])
cur = conn.cursor()
for row_id, port, remark, raw in cur.execute("SELECT id, port, remark, stream_settings FROM inbounds"):
    if not raw:
        continue
    data = json.loads(raw)
    rs = data.get("realitySettings")
    if isinstance(rs, dict) and rs.get("xver", 0) != 0:
        print(f"reset inbound id={row_id} port={port}: xver {rs['xver']} -> 0")
        rs["xver"] = 0
        cur.execute("UPDATE inbounds SET stream_settings = ? WHERE id = ?", (json.dumps(data), row_id))
conn.commit()
conn.close()
EOF

systemctl restart x-ui
```
