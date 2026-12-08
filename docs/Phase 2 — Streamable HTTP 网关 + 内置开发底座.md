继续项目开发，严格遵循 `AGENTS.md` 与 `docs/SPEC.md` 第 3.2、3.3 节规格。

现在执行 **Phase 2：Streamable HTTP MCP 网关 + 高效内置开发底座**。

### 本阶段任务
1. **工作区沙箱与凭据黑名单** `server/src/modules/dev-tools/workspace.guard.ts`：
   - 实现 `assertInWorkspace(targetPath, roots, extraBlockedDirs?)`：使用 `fs.realpathSync`（新建文件解析最近已存在父目录）防 `..` 穿越与 symlink 逃逸；Windows 盘符大小写归一化。
   - 硬编码永久屏蔽敏感目录：`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、`~/.docker`、`~/.config/gh`、`~/.gemini`，以及 Hub 自身的 `.env`、配置文件路径、`DATA_DIR`。
2. **文件与精准补丁工具** `server/src/modules/dev-tools/file.tools.ts`：
   - `fs_list`、`fs_search`（优先 `rg --json`，无 `rg` 自动降级纯 Node 搜索）。
   - `fs_read`：文本文件带行号返回（单次最多 300 行）；若目标为 `.png`/`.jpg`/`.jpeg`/`.webp` 且大小 ≤ 5MB，直接返回 MCP 标准 `{ type: "image", data: base64, mimeType }` 内容块。
   - `fs_batch_read`：一次并发读取最多 10 个文本代码片段，单文件报错不影响其余文件返回。
   - `fs_edit`：支持单处替换 (`oldText` + `newText`) 或**单文件多处原子补丁 (`edits: Array<{oldText, newText, expectedCount?}>`)**——所有补丁必须在内存校验通过后才原子写盘，任一处不匹配则拒绝写入并报告精准原因；成功后用 `diff` 库生成标准 Unified Diff 返回。
   - `fs_write_new`：默认禁止覆盖已存在文件。
3. **受控 Git 工具** `server/src/modules/dev-tools/git.tools.ts`：
   - 全部用 `execFile("git", [...args])` 杜绝命令注入，实现 `git_status`、`git_diff`、`git_log`、`git_checkpoint`、`git_commit`（硬拦截向 `protectedBranches` 提交）、`git_rollback`。
4. **混合同步+异步终端** `server/src/modules/dev-tools/shell.tools.ts`：
   - `exec_start(command, cwd, waitSec=15)`：黑名单正则拦截 + 沙箱目录校验；启动后最多同步等待 `min(waitSec, 25)` 秒——提前结束直接同步返回结果，超时转后台返回 `jobId`。
   - `exec_poll(jobId, waitSec=5)`：剥离 ANSI 色码、保留首 8KB + 尾 24KB 防爆上下文。
   - `exec_kill(jobId)`：调 `killProcessTree` 彻底终止整棵进程树；已结束任务 30 分钟后自动 GC。
5. **Streamable HTTP 网关** `server/src/modules/gateway/mcp-gateway.router.ts` 与初步 `tool-registry.service.ts`：
   - 挂载到 `createGatewayApp()` `/mcp`（强制 `requireBearerAuth`）：支持 `HEAD` (200)、`GET` (405)、`DELETE` (204)、`POST` (JSON-RPC 2.0，Notification 返 202)。
   - `initialize` 支持 `2025-11-25` / `2025-03-26`，并根据当前生效 `codingMode`（**默认 `"direct"` 直改模式** / 可选 `"handoff"` 接力模式）动态生成 `instructions`（附工作区列表与 `AGENTS.md`/`GEMINI.md` 探测提示，总长 ≤ 8KB）。
   - `tools/list` 全部带准确 `annotations`；`tools/call` 严格校验当前 Profile 工具白名单。

### 必须配套测试
编写 `server/src/__tests__/phase2.gateway-devtools.test.ts`：
1. 沙箱与黑名单测试：拦截 `../` 穿越、symlink 逃逸、以及即便把家目录加入白名单仍拒绝读取 `~/.ssh` 与 Hub 自身 `.env`。
2. 文件测试：`fs_read` 读 PNG 返回 `image` 内容块；`fs_batch_read` 一次读 3 个文件；`fs_edit` 多处原子补丁全部成功出 Diff、有一处不匹配时原文件字节级未改动。
3. Git 测试：临时真实 repo 走通 `git_checkpoint` -> 修改 -> `git_diff` -> 禁止提交 `main` -> 切分支提交 -> `git_rollback`。
4. Shell 测试：短任务同步完成、长任务转后台 `exec_poll` + `exec_kill` 进程彻底消失、黑名单拦截。
5. `/mcp` 协议测试：`HEAD /mcp` 未认证 401 / 认证 200；验证 `codingMode: "direct"` 与 `"handoff"` 下 `initialize.instructions` 文本正确切换；所有工具均有 `annotations`。

### 验收要求
运行 `npm run typecheck` 和 `npm test` 全部通过后停止汇报，不要进入 Phase 3。