现在执行最终阶段 **Phase 7：端到端全链路测试、Windows 一键脚本、文档与安全终审**。

### 本阶段任务
1. 编写端到端综合测试 `server/src/__tests__/phase7.e2e.test.ts`：
   - 模拟完整真实链路：初始化配置（默认 `codingMode: "direct"`）-> Admin 扫描并导入 Mock Stdio MCP 与模拟 `~/.gemini` 下的 Skill -> Admin 勾选开启 -> 通过 **DCR (`POST /oauth/register`)** 注册 Google 回调客户端 -> 走通 PKCE 授权与不轮换刷新 -> 调用 `/mcp` 验证 `initialize`（含 `direct` 指令与 Skill 轻索引）-> `fs_batch_read` -> `git_checkpoint` -> `fs_edit` 多处原子补丁生成 Diff 审阅链接 -> `exec_start` 跑测试 -> 调 Diff 审阅 API Commit -> 调 `GET /api/admin/doctor` 校验健康报告 -> 验证审计日志完整落库。
2. 编写 Windows 脚本：
   - `scripts/gen-secrets.ps1`：生成高强度随机 `OAUTH_CLIENT_ID`、`OAUTH_CLIENT_SECRET`、`HUB_MASTER_PASSWORD` 写入 `.env`（若 `.env` 已存在默认不覆盖）。
   - `scripts/start-windows.ps1`：校验 Node >= 22.13、自动检测并构建缺失或落后于源文件的 `dist`、启动双端口服务并打印控制台网址 `http://127.0.0.1:3334` 与快速提示。
3. 编写根目录 `README.md`：
   - 包含极速上手步骤、`npm run doctor` 用法、**FRP + VPS Nginx 配置模板**（主推，含 Cloudflare 灰云提醒）及 **Cloudflare Tunnel 备选要点**（不引入 Tailscale）、Gemini 绑定方式（支持留空 DCR 与手动填凭据双方案）、以及常见问题排错（含 Google 同域名连接器 401 提醒）。
4. **最终安全与质量自审**：
   - 逐项核查 `AGENTS.md` 全部 5 条安全红线是否 100% 落地、无未脱敏日志、无 Windows 僵尸进程、无 3333 越权路由。

### 验收要求
运行根目录 `npm run typecheck`、`npm run build`、`npm test` 全部 100% 通过，输出最终交付清单、测试总数与上线前自检步骤。