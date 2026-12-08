继续项目开发，严格遵循 `AGENTS.md` 与 `docs/SPEC.md` 第 3.1 节规格。

现在执行 **Phase 1：OAuth 2.1 + PKCE + 动态客户端注册 (DCR) 认证服务器**。

### 本阶段任务
1. 实现 `server/src/modules/oauth/oauth.store.ts`（基于 SQLite 持久化）：
   - `registerDynamicClient({ clientName, redirectUris, tokenEndpointAuthMethod })`：生成 `dcr_*` 客户端并入库 `oauth_clients`，超过 50 个时淘汰最久未用记录。
   - `findClient(clientId)`：先查 `.env` 预注册静态客户端，再查 `oauth_clients`。
   - `saveAuthCode` / `consumeAuthCode`（5 分钟有效、一次性消费）。
   - `issueInitialTokens(clientId)`：签发 24h `access_token` 和 90d `refresh_token` 入库 `oauth_tokens`。
   - `refreshAccessToken(refreshToken, clientId)`：**严禁轮换 `refresh_token`**（遵循 Google Persistent Linking），校验归属与有效性后签发新 `access_token`、延长原 `refresh_token` 90 天并返回完全相同的 `refresh_token`。
   - `verifyAccessToken(token)`、`revokeAllTokens(clearDcrClients?: boolean)`。
2. 实现 `server/src/modules/oauth/oauth.router.ts` 并挂载到 `createGatewayApp()`：
   - 显式挂载 `express.urlencoded({ extended: true })` 和 `express.json()`。
   - 统一回调白名单校验函数：`isAllowedRedirectUri(uri)` 严格匹配正则 `^https://oauth-redirect[a-z0-9-]*\.googleusercontent\.com/` 或 `OAUTH_EXTRA_REDIRECT_PREFIXES`。
   - 注册双路径 RFC 9728 元数据：`GET /.well-known/oauth-protected-resource` 与 `GET /.well-known/oauth-protected-resource/mcp`（返回相同 JSON）。
   - 注册 RFC 8414：`GET /.well-known/oauth-authorization-server`（包含 `registration_endpoint: "${HUB_PUBLIC_URL}/oauth/register"`）。
   - 注册 RFC 7591：`POST /oauth/register`（校验全部 `redirect_uris` 在白名单内 + IP 限流 20 次/小时，返回 `201`）。
   - 注册 `GET /oauth/authorize` 与 `POST /oauth/authorize`：校验 `client_id`、`redirect_uri`（DCR 客户端精确比对已注册列表）、`code_challenge_method === "S256"`；使用 `crypto.timingSafeEqual` 校验主密码并加 IP 限流（5 分钟错 10 次返回 429）；输出转义安全的中文授权确认页。
   - 注册 `POST /oauth/token`：兼容 `Basic Auth`、`body client_secret` 以及 DCR `none` 公开客户端；强制校验 PKCE `S256`、`redirect_uri`；实现 `authorization_code` 和不轮换的 `refresh_token` 流程。
   - 导出 `requireBearerAuth` 中间件（失败返回 401 + `WWW-Authenticate: Bearer resource_metadata="${HUB_PUBLIC_URL}/.well-known/oauth-protected-resource"`）。

### 必须配套测试
编写 `server/src/__tests__/phase1.oauth.test.ts`（supertest）：
1. 双路径 PRM 均返回 200 且内容一致；RFC 8414 包含 `registration_endpoint`。
2. DCR 注册测试：合法 Google 回调 (`https://oauth-redirect.googleusercontent.com/r/abc`) 注册成功返回 201；非法回调 (`https://evil.com/cb`) 返回 400。
3. 分别用 **预注册静态客户端（Basic & Body 两种方式）** 和 **DCR 公开客户端 (`auth_method: "none"`)** 走通完整 `authorize -> code -> token`（含 PKCE 错误拒绝、二次消费 `code` 拒绝）。
4. **核心测试**：`refresh_token` 刷新后返回的 `refresh_token` 与原值严格相等；重新实例化 store 读同一 SQLite 后 Token 仍有效。
5. 未带 Token 访问受保护路由返回 `401` 且带正确 `WWW-Authenticate`。

### 验收要求
运行 `npm run typecheck` 和 `npm test` 全部通过后停止汇报，不要进入 Phase 2。