using System.Windows;
using SuperMcpHub.Desktop.Models;
using SuperMcpHub.Desktop.ViewModels;

namespace SuperMcpHub.Desktop.Views;

public partial class SettingsWindow : Window
{
    private readonly WidgetViewModel _vm;

    public SettingsWindow(WidgetViewModel viewModel)
    {
        InitializeComponent();
        _vm = viewModel;

        AdminUrlBox.Text = _vm.Settings.AdminBaseUrl;
        RepoRootBox.Text = _vm.Settings.RepoRoot;
        AutoStartHubCheck.IsChecked = _vm.Settings.AutoStartHub;
        AlwaysOnTopCheck.IsChecked = _vm.AlwaysOnTop;
        LockPositionCheck.IsChecked = _vm.LockPosition;
        ClickThroughCheck.IsChecked = _vm.ClickThrough;
        OpacitySlider.Value = _vm.WindowOpacity;
        UpdateOpacityText();

        RefreshHostPanel();
        _vm.HubProcessManager.OutputReceived += OnHostOutput;
        _vm.HubProcessManager.StateChanged += OnHostStateChanged;
    }

    private void UpdateOpacityText()
    {
        if (OpacityValueText is not null)
        {
            OpacityValueText.Text = $"{Math.Round(OpacitySlider.Value * 100)}%";
        }
    }

    private void RefreshHostPanel()
    {
        HostStatusText.Text = _vm.HubProcessManager.StatusMessage;
        StopHubBtn.IsEnabled = _vm.HubProcessManager.IsManagedRunning;
        StartRestartBtn.Content = _vm.HubProcessManager.IsManagedRunning ? "重启托管 Hub" : "后台启动 Hub";

        var lines = _vm.HubProcessManager.GetRecentOutput();
        HostLogsBox.Text = lines.Count > 0
            ? string.Join(Environment.NewLine, lines)
            : "（当前为监视模式或尚未由桌面端启动托管进程）";
        HostLogsBox.ScrollToEnd();
    }

    private void OnHostOutput(string line)
    {
        Dispatcher.BeginInvoke(() =>
        {
            var lines = _vm.HubProcessManager.GetRecentOutput();
            HostLogsBox.Text = string.Join(Environment.NewLine, lines);
            HostLogsBox.ScrollToEnd();
        });
    }

    private void OnHostStateChanged(HubHostMode mode, string message)
    {
        Dispatcher.BeginInvoke(RefreshHostPanel);
    }

    private void OpacitySlider_ValueChanged(object sender, RoutedPropertyChangedEventArgs<double> e)
    {
        UpdateOpacityText();
    }

    private void BrowseRepo_Click(object sender, RoutedEventArgs e)
    {
        using var dialog = new System.Windows.Forms.FolderBrowserDialog
        {
            Description = "选择 Super MCP Hub 仓库根目录（包含 server/ 与 web/）",
            UseDescriptionForTitle = true,
            InitialDirectory = RepoRootBox.Text
        };

        if (dialog.ShowDialog() == System.Windows.Forms.DialogResult.OK)
        {
            RepoRootBox.Text = dialog.SelectedPath;
        }
    }

    private async void StartRestartHub_Click(object sender, RoutedEventArgs e)
    {
        ApplyFormToViewModel();
        StartRestartBtn.IsEnabled = false;
        try
        {
            var result = await _vm.StartOrRestartHubAsync();
            HostStatusText.Text = result.Message;
        }
        finally
        {
            StartRestartBtn.IsEnabled = true;
            RefreshHostPanel();
        }
    }

    private void StopHub_Click(object sender, RoutedEventArgs e)
    {
        _vm.StopManagedHub();
        RefreshHostPanel();
    }

    private void Save_Click(object sender, RoutedEventArgs e)
    {
        ApplyFormToViewModel();
        Close();
    }

    private void Cancel_Click(object sender, RoutedEventArgs e)
    {
        Close();
    }

    private void ApplyFormToViewModel()
    {
        _vm.ApplySettings(new WidgetSettings
        {
            AdminBaseUrl = AdminUrlBox.Text,
            RepoRoot = RepoRootBox.Text,
            AutoStartHub = AutoStartHubCheck.IsChecked == true,
            AlwaysOnTop = AlwaysOnTopCheck.IsChecked == true,
            LockPosition = LockPositionCheck.IsChecked == true,
            ClickThrough = ClickThroughCheck.IsChecked == true,
            WindowOpacity = OpacitySlider.Value,
            IsExpanded = _vm.IsExpanded,
            WindowLeft = _vm.Settings.WindowLeft,
            WindowTop = _vm.Settings.WindowTop
        });
    }

    protected override void OnClosed(EventArgs e)
    {
        _vm.HubProcessManager.OutputReceived -= OnHostOutput;
        _vm.HubProcessManager.StateChanged -= OnHostStateChanged;
        base.OnClosed(e);
    }
}
