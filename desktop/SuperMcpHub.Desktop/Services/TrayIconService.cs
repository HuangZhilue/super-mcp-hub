using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace SuperMcpHub.Desktop.Services;

public enum TrayVisualState
{
    Disconnected,
    Connected,
    Running,
    Error
}

public sealed class TrayIconService : IDisposable
{
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool DestroyIcon(IntPtr hIcon);

    private readonly NotifyIcon _notifyIcon;
    private readonly Dictionary<TrayVisualState, Icon> _icons = new();
    private readonly ToolStripMenuItem _toggleVisibleItem;
    private readonly ToolStripMenuItem _toggleExpandedItem;
    private readonly ToolStripMenuItem _alwaysOnTopItem;
    private readonly ToolStripMenuItem _clickThroughItem;
    private readonly ToolStripMenuItem _lockPositionItem;
    private readonly ToolStripMenuItem _startHubItem;
    private readonly ToolStripMenuItem _restartHubItem;
    private readonly ToolStripMenuItem _stopHubItem;
    private TrayVisualState _currentState = TrayVisualState.Disconnected;
    private bool _disposed;

    public event Action? ToggleWidgetRequested;
    public event Action? ToggleExpandRequested;
    public event Action? ToggleAlwaysOnTopRequested;
    public event Action? ToggleClickThroughRequested;
    public event Action? ToggleLockPositionRequested;
    public event Action<double>? SetOpacityRequested;
    public event Action? OpenWebConsoleRequested;
    public event Action? StartHubRequested;
    public event Action? RestartHubRequested;
    public event Action? StopHubRequested;
    public event Action? OpenSettingsRequested;
    public event Action? ResetPositionRequested;
    public event Action? ExitRequested;

    public TrayIconService()
    {
        _icons[TrayVisualState.Disconnected] = CreateStatusIcon(Color.FromArgb(248, 81, 73));
        _icons[TrayVisualState.Connected] = CreateStatusIcon(Color.FromArgb(63, 185, 80));
        _icons[TrayVisualState.Running] = CreateStatusIcon(Color.FromArgb(56, 189, 248));
        _icons[TrayVisualState.Error] = CreateStatusIcon(Color.FromArgb(227, 179, 65));

        var menu = new ContextMenuStrip();

        _toggleVisibleItem = new ToolStripMenuItem("隐藏悬浮窗", null, (_, _) => ToggleWidgetRequested?.Invoke());
        _toggleExpandedItem = new ToolStripMenuItem("展开迷你日志流", null, (_, _) => ToggleExpandRequested?.Invoke());
        var openConsoleItem = new ToolStripMenuItem("打开完整 Web 控制台", null, (_, _) => OpenWebConsoleRequested?.Invoke());

        _alwaysOnTopItem = new ToolStripMenuItem("窗口始终置顶") { CheckOnClick = false };
        _alwaysOnTopItem.Click += (_, _) => ToggleAlwaysOnTopRequested?.Invoke();

        _clickThroughItem = new ToolStripMenuItem("鼠标穿透（纯只读浮层）") { CheckOnClick = false };
        _clickThroughItem.Click += (_, _) => ToggleClickThroughRequested?.Invoke();

        _lockPositionItem = new ToolStripMenuItem("锁定悬浮窗位置") { CheckOnClick = false };
        _lockPositionItem.Click += (_, _) => ToggleLockPositionRequested?.Invoke();

        var opacityMenu = new ToolStripMenuItem("窗口透明度");
        foreach (var pct in new[] { 100, 94, 85, 72 })
        {
            var value = pct / 100.0;
            opacityMenu.DropDownItems.Add(new ToolStripMenuItem($"{pct}%", null, (_, _) => SetOpacityRequested?.Invoke(value)));
        }

        var resetPosItem = new ToolStripMenuItem("重置到右下角", null, (_, _) => ResetPositionRequested?.Invoke());

        var hubMenu = new ToolStripMenuItem("本地 Hub 服务");
        _startHubItem = new ToolStripMenuItem("后台启动本地 Hub", null, (_, _) => StartHubRequested?.Invoke());
        _restartHubItem = new ToolStripMenuItem("重启托管 Hub", null, (_, _) => RestartHubRequested?.Invoke());
        _stopHubItem = new ToolStripMenuItem("停止托管 Hub", null, (_, _) => StopHubRequested?.Invoke());
        hubMenu.DropDownItems.AddRange([_startHubItem, _restartHubItem, _stopHubItem]);

        var settingsItem = new ToolStripMenuItem("设置与服务状态…", null, (_, _) => OpenSettingsRequested?.Invoke());
        var exitItem = new ToolStripMenuItem("退出桌面客户端", null, (_, _) => ExitRequested?.Invoke());

        menu.Items.AddRange(
        [
            _toggleVisibleItem,
            _toggleExpandedItem,
            openConsoleItem,
            new ToolStripSeparator(),
            _alwaysOnTopItem,
            _clickThroughItem,
            _lockPositionItem,
            opacityMenu,
            resetPosItem,
            new ToolStripSeparator(),
            hubMenu,
            settingsItem,
            new ToolStripSeparator(),
            exitItem
        ]);

        _notifyIcon = new NotifyIcon
        {
            Icon = _icons[TrayVisualState.Disconnected],
            Text = "Super MCP Hub 悬浮监视器",
            ContextMenuStrip = menu,
            Visible = true
        };

        _notifyIcon.MouseClick += (_, e) =>
        {
            if (e.Button == MouseButtons.Left)
            {
                ToggleWidgetRequested?.Invoke();
            }
        };
        _notifyIcon.DoubleClick += (_, _) => OpenWebConsoleRequested?.Invoke();
    }

    public void UpdateState(
        TrayVisualState state,
        string tooltip,
        bool isWidgetVisible,
        bool isExpanded,
        bool alwaysOnTop,
        bool clickThrough,
        bool lockPosition,
        bool isManagedHubRunning)
    {
        if (_disposed) return;

        if (_currentState != state && _icons.TryGetValue(state, out var icon))
        {
            _currentState = state;
            _notifyIcon.Icon = icon;
        }

        _notifyIcon.Text = tooltip.Length > 63 ? tooltip[..63] : tooltip;
        _toggleVisibleItem.Text = isWidgetVisible ? "隐藏悬浮窗" : "显示悬浮窗";
        _toggleExpandedItem.Text = isExpanded ? "收起为极简胶囊" : "展开迷你日志流";
        _alwaysOnTopItem.Checked = alwaysOnTop;
        _clickThroughItem.Checked = clickThrough;
        _lockPositionItem.Checked = lockPosition;
        _startHubItem.Enabled = !isManagedHubRunning;
        _restartHubItem.Enabled = isManagedHubRunning;
        _stopHubItem.Enabled = isManagedHubRunning;
    }

    public void ShowBalloon(string title, string message, ToolTipIcon icon = ToolTipIcon.Info)
    {
        if (_disposed) return;
        _notifyIcon.ShowBalloonTip(2500, title, message, icon);
    }

    private static Icon CreateStatusIcon(Color statusColor)
    {
        using var bmp = new Bitmap(32, 32);
        using var g = Graphics.FromImage(bmp);
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.Clear(Color.Transparent);

        // Dark GitHub-console rounded square background
        using (var bgPath = CreateRoundedRect(new Rectangle(2, 2, 28, 28), 8))
        using (var bgBrush = new SolidBrush(Color.FromArgb(255, 17, 22, 29)))
        using (var borderPen = new Pen(Color.FromArgb(255, 48, 54, 61), 1.5f))
        {
            g.FillPath(bgBrush, bgPath);
            g.DrawPath(borderPen, bgPath);
        }

        // Hub pulse glyph (center stylized 'M' wave)
        using (var wavePen = new Pen(Color.FromArgb(255, 47, 129, 247), 2.4f)
        {
            StartCap = LineCap.Round,
            EndCap = LineCap.Round,
            LineJoin = LineJoin.Round
        })
        {
            g.DrawLines(wavePen,
            [
                new PointF(7, 20),
                new PointF(10.5f, 11),
                new PointF(15.5f, 18),
                new PointF(20.5f, 11),
                new PointF(24, 20)
            ]);
        }

        // Live status indicator dot at bottom-right
        using (var ringBrush = new SolidBrush(Color.FromArgb(255, 13, 17, 23)))
        using (var dotBrush = new SolidBrush(statusColor))
        {
            g.FillEllipse(ringBrush, 20, 20, 11, 11);
            g.FillEllipse(dotBrush, 21.5f, 21.5f, 8, 8);
        }

        var hIcon = bmp.GetHicon();
        try
        {
            return (Icon)Icon.FromHandle(hIcon).Clone();
        }
        finally
        {
            DestroyIcon(hIcon);
        }
    }

    private static GraphicsPath CreateRoundedRect(Rectangle bounds, int radius)
    {
        var path = new GraphicsPath();
        var diameter = radius * 2;
        path.AddArc(bounds.X, bounds.Y, diameter, diameter, 180, 90);
        path.AddArc(bounds.Right - diameter, bounds.Y, diameter, diameter, 270, 90);
        path.AddArc(bounds.Right - diameter, bounds.Bottom - diameter, diameter, diameter, 0, 90);
        path.AddArc(bounds.X, bounds.Bottom - diameter, diameter, diameter, 90, 90);
        path.CloseFigure();
        return path;
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _notifyIcon.Visible = false;
        _notifyIcon.Dispose();
        foreach (var icon in _icons.Values)
        {
            icon.Dispose();
        }
        _icons.Clear();
    }
}
