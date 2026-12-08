请先完整阅读根目录的 `AGENTS.md` 和 `docs/SPEC.md`，严格遵守其中所有架构与安全红线。

现在执行 **Phase 0：工程脚手架、配置层、SQLite 数据层与双端口骨架**。

### 本阶段任务
1. 初始化 npm workspaces 根目录 `package.json`（workspaces: `["server", "web"]`），提供根命令：`dev`、`build`、`typecheck`、`test`、`doctor`。
2. 初始化 `server/`（TypeScript 5.7+ ESM, `strict: true`, Express 4, `@modelcontextprotocol/sdk`, `zod`, `yaml`, `diff`, `vitest`, `supertest`）和最小 `web/` 占位 `package.json`。
3. 创建 `.env.example` 与 `config/hub.config.example.json`（默认 `codingMode: "direct"`、`exposeMode: "flat"`、`publicDiffReview: false`）。
4. 实现 `server/src/core/` 全部 5 个基础模块：
   - `env.ts`：zod 校验环境变量（`HUB_PUBLIC_URL`, `GATEWAY_PORT=3333`, `ADMIN_PORT=3334`, `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET`, `HUB_MASTER_PASSWORD`, `OAUTH_EXTRA_REDIRECT_PREFIXES`, `DATA_DIR`, `CONFIG_PATH`）。
   - `config.store.ts`：基于 zod Schema 校验 `hub.config.json`（含全局及 Profile 级 `codingMode: "direct" | "handoff"`），实现“写临时文件再 rename”的原子保存；文件不存在时自动初始化默认配置。
   - `db.ts`：使用 Node 内置 `node:sqlite` (`DatabaseSync`) 初始化 `hub.sqlite`，建好 5 张表：`oauth_clients`、`oauth_auth_codes`、`oauth_tokens`、`audit_logs`、`diff_reviews`（含合理索引）。
   - `logger.ts`：结构化脱敏日志器，自动递归脱敏键名含 `secret|password|token|authorization|apikey` 的字段。
   - `process.util.ts`：实现跨平台 `killProcessTree(pid: number)`，`win32` 下使用 `taskkill /pid ${pid} /T /F`。
5. 实现 `server/src/index.ts` 双端口启动骨架（`createGatewayApp()` 监听 `127.0.0.1:GATEWAY_PORT`，`createAdminApp()` 监听 `127.0.0.1:ADMIN_PORT`，各自提供 `GET /health`），并支持 `SIGINT`/`SIGTERM` 优雅退出。

### 必须配套测试
编写 `server/src/__tests__/phase0.core.test.ts`：
- 测试 `config.store` 自动初始化、默认 `codingMode === "direct"`、原子更新读写。
- 测试 `db.ts` 5 张表建表成功与基本 CRUD。
- 测试 `logger` 脱敏逻辑不泄露密钥和 Bearer Token。
- 测试 Gateway 与 Admin 双 App 实例互相独立。

### 验收要求
运行 `npm run typecheck` 和 `npm test` 全部通过后停止，汇报文件清单与测试结果。**不要提前进入 Phase 1。**