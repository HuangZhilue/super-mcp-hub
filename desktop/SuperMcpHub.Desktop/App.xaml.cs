using System.Threading;
using System.Windows;
using SuperMcpHub.Desktop.Services;
using SuperMcpHub.Desktop.ViewModels;
using SuperMcpHub.Desktop.Views;

namespace SuperMcpHub.Desktop;

public partial class App : System.Windows.Application
{
    private Mutex? _singleInstanceMutex;
    private SettingsStore? _settingsStore;
    private HubProcessManager? _hubProcessManager;
    private AuditStreamClient? _streamClient;
    private WidgetViewModel? _viewModel;
    private FloatingWidgetWindow? _widgetWindow;
    private TrayIconService? _trayIcon;
    private SettingsWindow? _settingsWindow;

    protected override async void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);

        _singleInstanceMutex = new Mutex(initiallyOwned: true, "Local\\SuperMcpHub.Desktop.SingleInstance", out var createdNew);
        if (!createdNew)
        {
            System.Windows.MessageBox.Show(
                "Super MCP Hub 桌面悬浮监视器已在运行中，请查看右下角系统托盘图标。",
                "Super MCP Hub",
                MessageBoxButton.OK,
                MessageBoxImage.Information);
            Shutdown();
            return;
        }

        _settingsStore = new SettingsStore();
        var settings = _settingsStore.Load();

        _hubProcessManager = new HubProcessManager();
        _streamClient = new AuditStreamClient(settings.AdminBaseUrl);
        _viewModel = new WidgetViewModel(Dispatcher, _settingsStore, settings, _streamClient, _hubProcessManager);

        _widgetWindow = new FloatingWidgetWindow(_viewModel);
        _trayIcon = new TrayIconService();

        WireEvents();

        _widgetWindow.Show();
        SyncTrayState();

        await _viewModel.InitializeAsync();
        SyncTrayState();
    }

    private void WireEvents()
    {
        if (_viewModel is null || _trayIcon is null || _widgetWindow is null) return;

        _viewModel.StateChangedForTray += SyncTrayState;
        _viewModel.OpenSettingsRequested += OpenSettingsDialog;
        _viewModel.MinimizeToTrayRequested += HideWidgetToTray;

        _trayIcon.ToggleWidgetRequested += () => Dispatcher.BeginInvoke(ToggleWidgetVisibility);
        _trayIcon.ToggleExpandRequested += () => Dispatcher.BeginInvoke(() =>
        {
            ShowWidget();
            _viewModel.IsExpanded = !_viewModel.IsExpanded;
        });
        _trayIcon.ToggleAlwaysOnTopRequested += () => Dispatcher.BeginInvoke(() =>
        {
            _viewModel.AlwaysOnTop = !_viewModel.AlwaysOnTop;
        });
        _trayIcon.ToggleClickThroughRequested += () => Dispatcher.BeginInvoke(() =>
        {
            _viewModel.ClickThrough = !_viewModel.ClickThrough;
            if (_viewModel.ClickThrough)
            {
                _trayIcon.ShowBalloon("已开启鼠标穿透", "悬浮窗不再拦截鼠标点击；可通过托盘右键菜单关闭。");
            }
        });
        _trayIcon.ToggleLockPositionRequested += () => Dispatcher.BeginInvoke(() =>
        {
            _viewModel.LockPosition = !_viewModel.LockPosition;
        });
        _trayIcon.SetOpacityRequested += opacity => Dispatcher.BeginInvoke(() =>
        {
            _viewModel.WindowOpacity = opacity;
        });
        _trayIcon.OpenWebConsoleRequested += () => Dispatcher.BeginInvoke(() => _viewModel.OpenWebConsole());
        _trayIcon.StartHubRequested += () => Dispatcher.BeginInvoke(async () =>
        {
            var res = await _viewModel.StartOrRestartHubAsync();
            _trayIcon.ShowBalloon("本地 Hub 服务", res.Message);
            SyncTrayState();
        });
        _trayIcon.RestartHubRequested += () => Dispatcher.BeginInvoke(async () =>
        {
            var res = await _viewModel.StartOrRestartHubAsync();
            _trayIcon.ShowBalloon("本地 Hub 服务", res.Message);
            SyncTrayState();
        });
        _trayIcon.StopHubRequested += () => Dispatcher.BeginInvoke(() =>
        {
            _viewModel.StopManagedHub();
            _trayIcon.ShowBalloon("本地 Hub 服务", "已停止由桌面端托管的 Hub 进程。");
            SyncTrayState();
        });
        _trayIcon.OpenSettingsRequested += () => Dispatcher.BeginInvoke(OpenSettingsDialog);
        _trayIcon.ResetPositionRequested += () => Dispatcher.BeginInvoke(() =>
        {
            ShowWidget();
            _widgetWindow.ResetToBottomRight();
        });
        _trayIcon.ExitRequested += () => Dispatcher.BeginInvoke(() => Shutdown());
    }

    private void ToggleWidgetVisibility()
    {
        if (_widgetWindow is null) return;
        if (_widgetWindow.IsVisible)
        {
            _widgetWindow.Hide();
        }
        else
        {
            ShowWidget();
        }

        SyncTrayState();
    }

    private void ShowWidget()
    {
        if (_widgetWindow is null) return;
        if (!_widgetWindow.IsVisible)
        {
            _widgetWindow.Show();
        }

        _widgetWindow.Activate();
        SyncTrayState();
    }

    private void HideWidgetToTray()
    {
        _widgetWindow?.Hide();
        SyncTrayState();
    }

    private void OpenSettingsDialog()
    {
        if (_viewModel is null) return;
        if (_settingsWindow is { IsVisible: true })
        {
            _settingsWindow.Activate();
            return;
        }

        _settingsWindow = new SettingsWindow(_viewModel);
        _settingsWindow.Closed += (_, _) => _settingsWindow = null;
        _settingsWindow.Show();
    }

    private void SyncTrayState()
    {
        if (_trayIcon is null || _viewModel is null || _widgetWindow is null || _hubProcessManager is null)
        {
            return;
        }

        _trayIcon.UpdateState(
            _viewModel.CurrentTrayState,
            _viewModel.TrayTooltip,
            _widgetWindow.IsVisible,
            _viewModel.IsExpanded,
            _viewModel.AlwaysOnTop,
            _viewModel.ClickThrough,
            _viewModel.LockPosition,
            _hubProcessManager.IsManagedRunning);
    }

    protected override void OnExit(ExitEventArgs e)
    {
        _settingsWindow?.Close();
        _widgetWindow?.Close();
        _trayIcon?.Dispose();
        _viewModel?.Dispose();
        _streamClient?.Dispose();
        _hubProcessManager?.Dispose();

        if (_singleInstanceMutex is not null)
        {
            try { _singleInstanceMutex.ReleaseMutex(); } catch { }
            _singleInstanceMutex.Dispose();
        }

        base.OnExit(e);
    }
}
