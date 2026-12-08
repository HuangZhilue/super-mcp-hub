继续项目开发，严格遵循 `AGENTS.md` 与 `docs/SPEC.md` 第 3.7 节规格。

现在执行 **Phase 5：Diff 审阅后端、`doctor` 一键体检服务与本地 Admin REST API**。

### 本阶段任务
1. **Diff 审阅服务** `server/src/modules/review/review.service.ts` 与 `review.router.ts`：
   - 将 `fs_edit`（当 `createReviewLink=true`）与 `git_diff` 接入 `ReviewService`，生成 32 字节随机 Token 快照存入 SQLite `diff_reviews`（30 分钟过期），返回本地或公网审阅链接。
   - `GET /api/review/:token`：返回 Diff 详情（过期返回 410）。
   - `POST /api/review/:token/commit` 与 `POST /api/review/:token/rollback`：Admin `3334` 可直接执行；Gateway `3333` 仅在 `publicDiffReview === true && allowReviewActions === true` 且请求头 `X-Hub-Master-Password` 校验通过时放行，否则返回 403/404。
2. **`doctor` 一键体检引擎** `server/src/modules/doctor/doctor.service.ts` 与 `server/src/doctor.cli.ts`：
   - 检查项（返回 `{ overall: "pass"|"warn"|"fail", checks: Array<{id, name, status, detail, hint?}> }`）：
     1. Node 版本 >= 22.13 与 SQLite 可写状态；
     2. 双端口监听状态及 **3333 端口安全隔离验证**（确认 `http://127.0.0.1:3333/api/admin/overview` 返回 404）；
     3. 本地 `git` 与 `rg` 命令可用性；
     4. `workspaceRoots` 存在性与 Git 初始化状态；
     5. 公网 HTTPS 穿透自检（请求 `${HUB_PUBLIC_URL}/.well-known/oauth-protected-resource/mcp`、RFC 8414 及 `HEAD /mcp` 确认返回 401 + `WWW-Authenticate`，若当前未开穿透则标 `warn` 并给出 FRP/Nginx 排查提示）；
     6. 当前 Profile 已启用外部 MCP 的连通探活。
   - 对接根脚本 `npm run doctor` 输出清晰终端彩色诊断报告。
3. **本地 Admin API** `server/src/modules/admin-api/admin.router.ts`（**严禁挂载到 Gateway 3333，仅挂 Admin 3334**）：
   - `GET /api/admin/overview`、`GET /api/admin/doctor`
   - `GET /api/admin/config`、`PUT /api/admin/config/security`（含全局 `codingMode: "direct" | "handoff"`、白名单、保护分支、黑名单、Diff 审阅开关）
   - `POST /api/admin/scan`、`POST /api/admin/scan/import`
   - `GET /api/admin/catalog`、`POST /api/admin/mcps/:serverId/probe`、`POST /api/admin/mcps/:serverId/restart`、`PUT /api/admin/mcps/:serverId/annotations`
   - `PUT /api/admin/profiles/:name`（支持单 Profile 级 `codingMode` 覆写与单 Tool 勾选）、`POST /api/admin/profiles/activate`、`PUT /api/admin/expose-mode`
   - `GET /api/admin/logs`、`GET /api/admin/logs/stream`（SSE 实时日志推送）
   - `POST /api/admin/oauth/revoke-all`（支持可选同时清理 DCR 客户端）
   - 生产模式 Admin 3334 托管 `web/dist`；若 `publicDiffReview === true`，Gateway 3333 仅挂载 `/review/:token` 和 `/api/review/:token*`。

### 必须配套测试
编写 `server/src/__tests__/phase5.admin-review-doctor.test.ts`：
1. **双端口隔离红线测试**：Gateway 3333 请求 `/api/admin/*` 全部返回 `404`；Admin 3334 返回 `200`。
2. Diff 审阅测试：创建 -> 读取 -> `publicDiffReview=false` 时 Gateway 返 404 -> 公网执行 Commit 未带主密码返 403 -> 带主密码成功 -> 过期返 410。
3. Profile 与 `codingMode` 实时生效测试：通过 Admin API 切换 `codingMode: "handoff"` 或禁用某工具后，紧接着调用 `/mcp` 立即生效。
4. `doctor` 测试：调用 `GET /api/admin/doctor` 返回全部结构化检查项。
5. OAuth 紧急吊销测试：`revoke-all` 后原有效 Token 立即 401。

### 验收要求
运行 `npm run typecheck` 和 `npm test` 全部通过后停止汇报，不要进入 Phase 6。