暂停推进下一阶段。请切换为【严格安全与协议审计专家】角色，审查刚才这个 Phase 的全部代码，重点核查：
1. 是否违反 `AGENTS.md` 任何一条安全红线（双端口隔离、realpath + 凭据目录黑名单、DCR 回调正则白名单、Refresh Token 不轮换、Windows `taskkill /T /F`）？
2. `skills.service.ts` 读取位于 `~/.gemini` 下的已注册 Skill 时，是否会误触 `fs_read` 的黑名单？
3. 是否存在未处理的 Promise rejection、子进程句柄泄漏或 Windows 反斜杠路径边界 Bug？

先列出所有问题和风险等级，修复并补回归测试后，再跑一遍 `npm run typecheck && npm test`。