using System.Diagnostics;
using System.IO;
using System.Net.Http;
using SuperMcpHub.Desktop.Models;

namespace SuperMcpHub.Desktop.Services;

public sealed class HubProcessManager : IDisposable
{
    private const int MaxLogLines = 120;

    private readonly object _sync = new();
    private readonly Queue<string> _recentOutput = new();
    private readonly HttpClient _probeClient = new() { Timeout = TimeSpan.FromSeconds(2) };
    private Process? _managedProcess;
    private HubHostMode _mode = HubHostMode.Disconnected;
    private string _statusMessage = "未连接";
    private bool _disposed;

    public event Action<HubHostMode, string>? StateChanged;
    public event Action<string>? OutputReceived;

    public HubHostMode Mode
    {
        get { lock (_sync) return _mode; }
    }

    public string StatusMessage
    {
        get { lock (_sync) return _statusMessage; }
    }

    public bool IsManagedRunning
    {
        get
        {
            lock (_sync)
            {
                return _managedProcess is { HasExited: false };
            }
        }
    }

    public IReadOnlyList<string> GetRecentOutput()
    {
        lock (_sync)
        {
            return _recentOutput.ToArray();
        }
    }

    public async Task<bool> ProbeHealthAsync(string adminBaseUrl, CancellationToken ct = default)
    {
        try
        {
            using var res = await _probeClient.GetAsync($"{adminBaseUrl.TrimEnd('/')}/health", ct);
            var alive = res.IsSuccessStatusCode;
            if (alive && !IsManagedRunning)
            {
                SetState(HubHostMode.ExternalRunning, "外部 Hub 运行中");
            }
            else if (!alive && !IsManagedRunning && Mode == HubHostMode.ExternalRunning)
            {
                SetState(HubHostMode.Disconnected, "未检测到运行中的 Hub");
            }

            return alive;
        }
        catch
        {
            if (!IsManagedRunning && Mode == HubHostMode.ExternalRunning)
            {
                SetState(HubHostMode.Disconnected, "未检测到运行中的 Hub");
            }

            return false;
        }
    }

    public async Task<(bool Ok, string Message)> StartAsync(
        string repoRoot,
        string adminBaseUrl,
        CancellationToken ct = default)
    {
        if (IsManagedRunning)
        {
            return (true, "托管的本地 Hub 已在运行");
        }

        if (await ProbeHealthAsync(adminBaseUrl, ct))
        {
            SetState(HubHostMode.ExternalRunning, "检测到外部 Hub 已在运行，自动切换为监视模式");
            return (true, "外部 Hub 已在运行，已自动连接");
        }

        if (string.IsNullOrWhiteSpace(repoRoot) || !Directory.Exists(repoRoot))
        {
            const string msg = "未配置有效的仓库根目录，请在设置中指定 Super MCP Hub 目录";
            SetState(HubHostMode.ManagedError, msg);
            return (false, msg);
        }

        var entryJs = Path.Combine(repoRoot, "server", "dist", "index.js");
        if (!File.Exists(entryJs))
        {
            var msg = $"未找到 {entryJs}，请先在仓库根目录运行 npm run build";
            SetState(HubHostMode.ManagedError, msg);
            return (false, msg);
        }

        SetState(HubHostMode.ManagedStarting, "正在后台静默启动本地 Hub…");

        var startInfo = new ProcessStartInfo
        {
            FileName = "node",
            Arguments = $"\"{entryJs}\"",
            WorkingDirectory = repoRoot,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };

        try
        {
            var proc = new Process
            {
                StartInfo = startInfo,
                EnableRaisingEvents = true
            };

            proc.OutputDataReceived += (_, e) =>
            {
                if (!string.IsNullOrWhiteSpace(e.Data))
                {
                    AppendOutput(e.Data);
                }
            };
            proc.ErrorDataReceived += (_, e) =>
            {
                if (!string.IsNullOrWhiteSpace(e.Data))
                {
                    AppendOutput($"[stderr] {e.Data}");
                }
            };
            proc.Exited += (_, _) =>
            {
                var exitCode = SafeExitCode(proc);
                lock (_sync)
                {
                    if (ReferenceEquals(_managedProcess, proc))
                    {
                        _managedProcess = null;
                    }
                }

                AppendOutput($"[hub] 托管进程已退出（exitCode={exitCode}）");
                if (!_disposed)
                {
                    SetState(
                        exitCode == 0 ? HubHostMode.Disconnected : HubHostMode.ManagedError,
                        exitCode == 0 ? "托管 Hub 已停止" : $"托管 Hub 异常退出（code {exitCode}）");
                }
            };

            if (!proc.Start())
            {
                const string msg = "无法启动 node 进程，请检查 Node.js >= 22.13 是否在 PATH 中";
                SetState(HubHostMode.ManagedError, msg);
                return (false, msg);
            }

            proc.BeginOutputReadLine();
            proc.BeginErrorReadLine();

            lock (_sync)
            {
                _managedProcess = proc;
            }

            AppendOutput($"[hub] 已后台启动 node server/dist/index.js (PID={proc.Id})");

            // Wait up to 8 seconds for Admin health endpoint to come online.
            for (var i = 0; i < 32; i++)
            {
                if (proc.HasExited)
                {
                    var code = SafeExitCode(proc);
                    var err = $"本地 Hub 启动失败并退出（code {code}）";
                    SetState(HubHostMode.ManagedError, err);
                    return (false, err);
                }

                if (await ProbeHealthAsync(adminBaseUrl, ct))
                {
                    SetState(HubHostMode.ManagedRunning, $"托管 Hub 运行中 (PID {proc.Id})");
                    return (true, $"托管 Hub 已就绪 (PID {proc.Id})");
                }

                await Task.Delay(250, ct);
            }

            SetState(HubHostMode.ManagedRunning, $"托管 Hub 已启动 (PID {proc.Id})，等待健康检查…");
            return (true, $"托管 Hub 已启动 (PID {proc.Id})");
        }
        catch (Exception ex)
        {
            var msg = $"启动本地 Hub 失败：{ex.Message}";
            AppendOutput($"[error] {msg}");
            SetState(HubHostMode.ManagedError, msg);
            return (false, msg);
        }
    }

    public async Task<(bool Ok, string Message)> RestartAsync(
        string repoRoot,
        string adminBaseUrl,
        CancellationToken ct = default)
    {
        if (!IsManagedRunning)
        {
            return await StartAsync(repoRoot, adminBaseUrl, ct);
        }

        StopManaged();
        await Task.Delay(350, ct);
        return await StartAsync(repoRoot, adminBaseUrl, ct);
    }

    public void StopManaged()
    {
        Process? proc;
        lock (_sync)
        {
            proc = _managedProcess;
            _managedProcess = null;
        }

        if (proc is null)
        {
            return;
        }

        try
        {
            if (!proc.HasExited)
            {
                KillProcessTreeWindows(proc.Id);
                proc.WaitForExit(3000);
            }
        }
        catch
        {
            // Best-effort cleanup on shutdown.
        }
        finally
        {
            try { proc.Dispose(); } catch { }
        }

        if (!_disposed)
        {
            SetState(HubHostMode.Disconnected, "已停止托管 Hub");
        }
    }

    private static void KillProcessTreeWindows(int pid)
    {
        try
        {
            using var killer = Process.Start(new ProcessStartInfo
            {
                FileName = "taskkill",
                Arguments = $"/PID {pid} /T /F",
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            });
            killer?.WaitForExit(3000);
        }
        catch
        {
            try
            {
                using var target = Process.GetProcessById(pid);
                target.Kill(entireProcessTree: true);
            }
            catch
            {
                // Process already exited.
            }
        }
    }

    private static int SafeExitCode(Process proc)
    {
        try { return proc.HasExited ? proc.ExitCode : -1; }
        catch { return -1; }
    }

    private void AppendOutput(string line)
    {
        var stamped = $"{DateTime.Now:HH:mm:ss} {line}";
        lock (_sync)
        {
            _recentOutput.Enqueue(stamped);
            while (_recentOutput.Count > MaxLogLines)
            {
                _recentOutput.Dequeue();
            }
        }

        OutputReceived?.Invoke(stamped);
    }

    private void SetState(HubHostMode mode, string message)
    {
        lock (_sync)
        {
            _mode = mode;
            _statusMessage = message;
        }

        StateChanged?.Invoke(mode, message);
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        StopManaged();
        _probeClient.Dispose();
    }
}
