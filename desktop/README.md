# Super MCP Hub Desktop (WPF / .NET 11)

原生 Windows 顶层悬浮窗 + 系统托盘桌面客户端，零第三方 NuGet 依赖，基于 `.NET 11` (`net11.0-windows`) + WPF 构建。

## 核心能力

1. **极简顶层悬浮胶囊态（默认约 `400×48`）**
   - 暗色圆角无边框置顶浮窗（`WS_EX_TOOLWINDOW`，不占任务栏与 `Alt+Tab`）。
   - 实时接入 `/api/admin/logs/stream` SSE 流与 `/api/admin/status`，触发工具瞬间即显示工具名与 **50ms 实时跳动耗时**。
   - 与 Web 端同款的 **1.2s 余光强调动效**（左侧亮条 + 渐变光晕 + 斜向扫光），按执行中（青蓝）/ 成功（翠绿）/ 警告（琥珀）/ 失败（珊瑚红）自动着色。
   - 支持自由拖拽、贴边磁吸、记忆位置、透明度调节、锁定拖拽、鼠标穿透（纯只读浮层）。

2. **一键展开迷你实时日志流（点击 `▾` 或双击顶栏）**
   - 实时展示最近 80 条审计记录，每条均支持“触发即入场 + 旋转指示器 + 实时计时 + 原位结束 + 1.2s 强调扫光”。
   - 点击任意日志行可原位展开查看脱敏 JSON 参数、结果摘要、错误信息与一键复制。
   - 支持暂停滚动（后台缓冲）、重载历史、清理当前显示（不删数据库）。

3. **系统托盘与可选静默托管本地 Hub**
   - 自动探测 `127.0.0.1:3334/health`：若外部终端已运行 Hub，自动以只读监视模式挂载，退出客户端不会影响外部服务。
   - 若外部未运行，可在托盘菜单或设置页点击「后台启动 Hub」（无黑框窗口），退出或停止时通过 `taskkill /PID <pid> /T /F` 彻底清理进程树。

## 构建与运行

> 注意：如果系统 `PATH` 中 `C:\Program Files (x86)\dotnet` 排在前面，请使用 64 位 `.NET 11 SDK`（`C:\Program Files\dotnet\dotnet.exe`）或在 Visual Studio 中直接打开 `desktop/SuperMcpHub.Desktop.sln`。

```powershell
# 调试构建
& "C:\Program Files\dotnet\dotnet.exe" build desktop\SuperMcpHub.Desktop.sln

# 直接运行
& "C:\Program Files\dotnet\dotnet.exe" run --project desktop\SuperMcpHub.Desktop\SuperMcpHub.Desktop.csproj

# 发布单文件 Release 可执行程序（依赖本机 .NET 11 Desktop Runtime，体积极小）
& "C:\Program Files\dotnet\dotnet.exe" publish desktop\SuperMcpHub.Desktop\SuperMcpHub.Desktop.csproj -c Release -r win-x64 --self-contained false -p:PublishSingleFile=true -o desktop\SuperMcpHub.Desktop\publish
```
