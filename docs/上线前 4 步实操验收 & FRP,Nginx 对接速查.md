# 上线前 4 步实操验收 & FRP/Nginx 对接速查

AI 交付全部 8 个 Phase 后，你只需按下面 4 步就能直接用上：

### 第 1 步：本地初始化与自动体检
```powershell
# 1. 生成密钥到 .env，然后把 HUB_PUBLIC_URL 改成你的二级域名 (如 https://mcp.your-domain.com)
.\scripts\gen-secrets.ps1

# 2. 启动双端口服务（3333 网关 + 3334 本地控制台）
.\scripts\start-windows.ps1

# 3. 命令行跑一次体检（也可在浏览器 http://127.0.0.1:3334 仪表盘点“一键体检”）
npm run doctor
```

### 第 2 步：在本地控制台完成首配
浏览器打开 **`http://127.0.0.1:3334`**（Vue 3 控制台由 Admin 端口托管 `web/dist`，开发期可另开
`npm run dev --workspace web` 走 Vite 代理）：
1. **仪表盘**：先点「一键体检 (Doctor)」确认双端口隔离、公网 HTTPS、OAuth/DCR、`git`/`rg` 与 MCP 探活全绿；顶栏可一键快切 Profile、`Flat/Meta` 与协作模式，红色按钮可「紧急吊销全部 Gemini 授权」。
2. 进入 **「安全策略」**：添加允许 Gemini 开发的本地项目根目录（`workspaceRoots`），确认协作模式为默认的 **「Gemini 直接修改代码 (`direct`)」**。
3. 进入 **「本地资产扫描」**：点「一键扫描」，按 Antigravity / VS Code / Copilot / Hermes / Claude / Cursor 分 Tab 勾选要导入的外部 MCP 与 Skills（含占位符的条目可先填值再导入）。
4. 进入 **「暴露开关矩阵」**：勾选当前 Profile 要暴露的工具（建议 `flat` 模式控制在 15–25 个；超过 30 个切 `meta` 模式），外部 MCP 可展开到单 Tool 粒度并手动覆写 `readOnlyHint`。
5. 进入 **「审计日志」**：SSE 实时查看调用记录，点开可看脱敏参数与报错详情。
6. Diff 审阅页：`http://127.0.0.1:3334/#/review/<token>`，`diff2html` 左右分栏红绿对比（窄屏自动切统一视图），可直接提交 Commit 或一键回滚；公网访问时会自动弹出主密码二次验证。

### 第 3 步：配置 FRP + VPS Nginx（仅映射 3333，绝不映射 3334）

**本机 `frpc.toml`**：
```toml
[[proxies]]
name = "super-mcp-hub"
type = "tcp"
localIP = "127.0.0.1"
localPort = 3333
remotePort = 13333
```

**VPS Nginx（Cloudflare DNS 对应域名务必设为「仅 DNS / 灰云」）**：
```nginx
server {
    listen 443 ssl http2;
    server_name mcp.your-domain.com;

    ssl_certificate     /etc/letsencrypt/live/mcp.your-domain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/mcp.your-domain.com/privkey.pem;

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

    # 如需手机在公网打开 Diff 审阅页再取消注释（并同步在控制台开启 publicDiffReview）
    # location ~ ^/(review/|api/review/) {
    #     proxy_pass http://127.0.0.1:13333;
    #     proxy_http_version 1.1;
    #     proxy_set_header Host $host;
    #     proxy_set_header X-Forwarded-Proto https;
    # }

    location / {
        return 404;
    }
}
```
配置完再点一次 **`npm run doctor`**，看到「公网 HTTPS / 双路径 PRM / `HEAD /mcp` 401」全变绿，就可以去绑 Gemini 了。

### 第 4 步：绑定 Gemini App 并做端到端验收
打开你最早截图里的 **Gemini → 关联应用 → + 自定义**：
* **MCP 服务器网址**：`https://mcp.your-domain.com/mcp`（**末尾不要带 `/`**）
* **其他设置（二选一）**：
  * **最省事（DCR 模式）**：客户端 ID 和客户端密钥 **直接留空**；
  * **或手动模式**：填入 `.env` 中的 `OAUTH_CLIENT_ID` 和 `OAUTH_CLIENT_SECRET`。
* 点 **「下一步」** → 在跳出的本机授权页输入 `HUB_MASTER_PASSWORD` → 授权成功。
* **避坑牢记**：Google 按域名绑定连接器，不要在同一个 `mcp.your-domain.com` 下建两个测试应用，若要重绑请先删除旧的自定义应用再重新添加。

绑定后在 Gemini 对话框跑一遍完整闭环即可验收：
> 「`@Super MCP Hub` 帮我批量读一下项目核心代码，先建一个 git checkpoint，然后把 xxx 逻辑重构并修掉这个 Bug，跑一下单元测试确认全绿，最后用 diff 展示改了什么并给我 Diff 审阅链接。」