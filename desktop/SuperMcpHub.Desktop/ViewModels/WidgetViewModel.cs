using System.Collections.ObjectModel;
using System.Diagnostics;
using System.Windows;
using System.Windows.Media;
using System.Windows.Threading;
using SuperMcpHub.Desktop.Models;
using SuperMcpHub.Desktop.Services;
using Brush = System.Windows.Media.Brush;
using Clipboard = System.Windows.Clipboard;
using Color = System.Windows.Media.Color;

namespace SuperMcpHub.Desktop.ViewModels;

public sealed class WidgetViewModel : ObservableObject, IDisposable
{
    private const int MaxVisibleEntries = 80;
    private const int MaxPauseBuffer = 500;
    private const int FinishReflashMinAgeMs = 450;

    private static readonly SolidColorBrush BrushConnected = Freeze(Color.FromRgb(0x3F, 0xB9, 0x50));
    private static readonly SolidColorBrush BrushRunning = Freeze(Color.FromRgb(0x38, 0xBD, 0xF8));
    private static readonly SolidColorBrush BrushWarn = Freeze(Color.FromRgb(0xE3, 0xB3, 0x41));
    private static readonly SolidColorBrush BrushDisconnected = Freeze(Color.FromRgb(0xF8, 0x51, 0x49));
    private static readonly SolidColorBrush BrushMutedLine = Freeze(Color.FromRgb(0x21, 0x26, 0x2D));

    private static readonly LinearGradientBrush BottomGlowOk = FreezeVerticalGlow(Color.FromArgb(0x34, 0x3F, 0xB9, 0x50));
    private static readonly LinearGradientBrush BottomGlowRunning = FreezeVerticalGlow(Color.FromArgb(0x42, 0x38, 0xBD, 0xF8));
    private static readonly LinearGradientBrush BottomGlowWarn = FreezeVerticalGlow(Color.FromArgb(0x3A, 0xE3, 0xB3, 0x41));
    private static readonly LinearGradientBrush BottomGlowFail = FreezeVerticalGlow(Color.FromArgb(0x44, 0xF8, 0x51, 0x49));
    private static readonly SolidColorBrush BottomGlowIdle = Freeze(Colors.Transparent);

    private readonly Dispatcher _dispatcher;
    private readonly SettingsStore _settingsStore;
    private readonly AuditStreamClient _streamClient;
    private readonly HubProcessManager _hubProcessManager;
    private readonly DispatcherTimer _liveClockTimer;
    private readonly DispatcherTimer _statusPollTimer;
    private readonly Dictionary<string, AuditLogItemViewModel> _entryIndex = new(StringComparer.Ordinal);
    private readonly List<AuditLogDto> _pauseBuffer = [];

    private WidgetSettings _settings;
    private long _serverClockOffsetMs;
    private long _highestSeenId = -1;
    private StreamConnectionState _connectionState = StreamConnectionState.Offline;
    private bool _isConnected;
    private bool _isPaused;
    private int _pausedBufferCount;
    private int _runningCount;
    private int _failureCount;
    private int _todayToolCalls;
    private string _activeProfile = "coding";
    private string _connectionLabel = "连接中…";
    private string _hubHostStatus = "检测中…";
    private HubHostMode _hubHostMode = HubHostMode.Disconnected;
    private int _pillFlashToken;
    private FlashTone _pillFlashTone = FlashTone.None;
    private bool _disposed;

    public event Action? StateChangedForTray;
    public event Action? OpenSettingsRequested;
    public event Action? MinimizeToTrayRequested;

    public WidgetViewModel(
        Dispatcher dispatcher,
        SettingsStore settingsStore,
        WidgetSettings settings,
        AuditStreamClient streamClient,
        HubProcessManager hubProcessManager)
    {
        _dispatcher = dispatcher;
        _settingsStore = settingsStore;
        _settings = settings;
        _streamClient = streamClient;
        _hubProcessManager = hubProcessManager;

        Entries = [];

        ToggleExpandCommand = new RelayCommand(() => IsExpanded = !IsExpanded);
        ToggleAlwaysOnTopCommand = new RelayCommand(() => AlwaysOnTop = !AlwaysOnTop);
        TogglePauseCommand = new RelayCommand(TogglePause);
        ClearViewCommand = new RelayCommand(ClearView);
        ReloadHistoryCommand = new RelayCommand(() => _ = LoadHistoryAsync());
        OpenWebConsoleCommand = new RelayCommand(OpenWebConsole);
        OpenSettingsCommand = new RelayCommand(() => OpenSettingsRequested?.Invoke());
        MinimizeToTrayCommand = new RelayCommand(() => MinimizeToTrayRequested?.Invoke());
        ToggleEntryExpandCommand = new RelayCommand(param =>
        {
            if (param is AuditLogItemViewModel item)
            {
                item.IsExpanded = !item.IsExpanded;
            }
        });
        CopyTextCommand = new RelayCommand(param =>
        {
            if (param is string text && !string.IsNullOrEmpty(text))
            {
                try { Clipboard.SetText(text); } catch { }
            }
        });
        StartOrRestartHubCommand = new RelayCommand(() => _ = StartOrRestartHubAsync());
        StopHubCommand = new RelayCommand(StopManagedHub);

        _liveClockTimer = new DispatcherTimer(DispatcherPriority.Render, _dispatcher)
        {
            Interval = TimeSpan.FromMilliseconds(50)
        };
        _liveClockTimer.Tick += (_, _) => TickRunningEntries();

        _statusPollTimer = new DispatcherTimer(DispatcherPriority.Background, _dispatcher)
        {
            Interval = TimeSpan.FromSeconds(15)
        };
        _statusPollTimer.Tick += (_, _) => _ = RefreshStatusAsync();

        _streamClient.ConnectionChanged += OnConnectionChanged;
        _streamClient.ConnectionStateChanged += OnConnectionStateChanged;
        _streamClient.AuditReceived += OnAuditReceived;
        _streamClient.ServerClockSynced += OnServerClockSynced;
        _hubProcessManager.StateChanged += OnHubProcessStateChanged;
    }

    public ObservableCollection<AuditLogItemViewModel> Entries { get; }
    public HubProcessManager HubProcessManager => _hubProcessManager;
    public WidgetSettings Settings => _settings;

    public RelayCommand ToggleExpandCommand { get; }
    public RelayCommand ToggleAlwaysOnTopCommand { get; }
    public RelayCommand TogglePauseCommand { get; }
    public RelayCommand ClearViewCommand { get; }
    public RelayCommand ReloadHistoryCommand { get; }
    public RelayCommand OpenWebConsoleCommand { get; }
    public RelayCommand OpenSettingsCommand { get; }
    public RelayCommand MinimizeToTrayCommand { get; }
    public RelayCommand ToggleEntryExpandCommand { get; }
    public RelayCommand CopyTextCommand { get; }
    public RelayCommand StartOrRestartHubCommand { get; }
    public RelayCommand StopHubCommand { get; }

    public StreamConnectionState ConnectionState
    {
        get => _connectionState;
        private set
        {
            if (SetProperty(ref _connectionState, value))
            {
                OnPropertyChanged(nameof(IsReconnecting));
                OnPropertyChanged(nameof(IsOffline));
                OnPropertyChanged(nameof(IsConnectionAttention));
                OnPropertyChanged(nameof(ConnectionBrush));
                OnPropertyChanged(nameof(ConnectionTooltip));
                OnPropertyChanged(nameof(PillHeaderTooltip));
                OnPropertyChanged(nameof(PillPrimaryText));
                OnPropertyChanged(nameof(PillSecondaryText));
            }
        }
    }

    public bool IsReconnecting => _connectionState == StreamConnectionState.Reconnecting;
    public bool IsOffline => _connectionState == StreamConnectionState.Offline;
    public bool IsConnectionAttention => _connectionState != StreamConnectionState.Connected;

    public bool IsConnected
    {
        get => _isConnected;
        private set
        {
            if (SetProperty(ref _isConnected, value))
            {
                OnPropertyChanged(nameof(IsDisconnected));
                OnPropertyChanged(nameof(IsConnectionAttention));
                OnPropertyChanged(nameof(ConnectionBrush));
                OnPropertyChanged(nameof(ConnectionTooltip));
                OnPropertyChanged(nameof(PillHeaderTooltip));
                OnPropertyChanged(nameof(PillPrimaryText));
                OnPropertyChanged(nameof(PillSecondaryText));
                StateChangedForTray?.Invoke();
            }
        }
    }

    public bool IsDisconnected => !IsConnected;

    public string ConnectionLabel
    {
        get => _connectionLabel;
        private set
        {
            if (SetProperty(ref _connectionLabel, value))
            {
                OnPropertyChanged(nameof(ConnectionTooltip));
            }
        }
    }

    public bool IsPaused
    {
        get => _isPaused;
        private set
        {
            if (SetProperty(ref _isPaused, value))
            {
                OnPropertyChanged(nameof(PauseButtonText));
            }
        }
    }

    public int PausedBufferCount
    {
        get => _pausedBufferCount;
        private set
        {
            if (SetProperty(ref _pausedBufferCount, value))
            {
                OnPropertyChanged(nameof(PauseButtonText));
            }
        }
    }

    public string PauseButtonText => IsPaused ? $"恢复 ({PausedBufferCount})" : "暂停";

    public int RunningCount
    {
        get => _runningCount;
        private set
        {
            if (SetProperty(ref _runningCount, value))
            {
                OnPropertyChanged(nameof(HasRunning));
                OnPropertyChanged(nameof(PillLogIsRunning));
                OnPropertyChanged(nameof(PillBottomLogBrush));
                OnPropertyChanged(nameof(PillBottomLogGlowBrush));
                OnPropertyChanged(nameof(PillLogStatusTooltip));
                OnPropertyChanged(nameof(PillHeaderTooltip));
                OnPropertyChanged(nameof(PillPrimaryText));
                OnPropertyChanged(nameof(PillSecondaryText));
                OnPropertyChanged(nameof(PillDurationText));
                OnPropertyChanged(nameof(PillDurationBrush));
                StateChangedForTray?.Invoke();
            }
        }
    }

    public bool HasRunning => RunningCount > 0;

    public int FailureCount
    {
        get => _failureCount;
        private set => SetProperty(ref _failureCount, value);
    }

    public int TodayToolCalls
    {
        get => _todayToolCalls;
        private set
        {
            if (SetProperty(ref _todayToolCalls, value))
            {
                OnPropertyChanged(nameof(PillSecondaryText));
                OnPropertyChanged(nameof(PillHeaderTooltip));
            }
        }
    }

    public string ActiveProfile
    {
        get => _activeProfile;
        private set
        {
            if (SetProperty(ref _activeProfile, value))
            {
                OnPropertyChanged(nameof(PillSecondaryText));
                OnPropertyChanged(nameof(PillHeaderTooltip));
            }
        }
    }

    public string HubHostStatus
    {
        get => _hubHostStatus;
        private set => SetProperty(ref _hubHostStatus, value);
    }

    public HubHostMode HubHostMode
    {
        get => _hubHostMode;
        private set
        {
            if (SetProperty(ref _hubHostMode, value))
            {
                OnPropertyChanged(nameof(HubActionButtonText));
                StateChangedForTray?.Invoke();
            }
        }
    }

    public string HubActionButtonText => _hubProcessManager.IsManagedRunning ? "重启 Hub" : "启动 Hub";

    public bool IsExpanded
    {
        get => _settings.IsExpanded;
        set
        {
            if (_settings.IsExpanded == value) return;
            _settings.IsExpanded = value;
            OnPropertyChanged();
            OnPropertyChanged(nameof(PillHeaderCornerRadius));
            SaveSettings();
            StateChangedForTray?.Invoke();
        }
    }

    public CornerRadius PillHeaderCornerRadius =>
        IsExpanded ? new CornerRadius(11, 11, 0, 0) : new CornerRadius(11);

    public bool AlwaysOnTop
    {
        get => _settings.AlwaysOnTop;
        set
        {
            if (_settings.AlwaysOnTop == value) return;
            _settings.AlwaysOnTop = value;
            OnPropertyChanged();
            SaveSettings();
            StateChangedForTray?.Invoke();
        }
    }

    public bool ClickThrough
    {
        get => _settings.ClickThrough;
        set
        {
            if (_settings.ClickThrough == value) return;
            _settings.ClickThrough = value;
            OnPropertyChanged();
            SaveSettings();
            StateChangedForTray?.Invoke();
        }
    }

    public bool LockPosition
    {
        get => _settings.LockPosition;
        set
        {
            if (_settings.LockPosition == value) return;
            _settings.LockPosition = value;
            OnPropertyChanged();
            SaveSettings();
            StateChangedForTray?.Invoke();
        }
    }

    public double WindowOpacity
    {
        get => _settings.WindowOpacity;
        set
        {
            var clamped = Math.Clamp(value, 0.55, 1.0);
            if (Math.Abs(_settings.WindowOpacity - clamped) < 0.005) return;
            _settings.WindowOpacity = clamped;
            OnPropertyChanged();
            SaveSettings();
        }
    }

    public int PillFlashToken
    {
        get => _pillFlashToken;
        private set => SetProperty(ref _pillFlashToken, value);
    }

    public FlashTone PillFlashTone
    {
        get => _pillFlashTone;
        private set => SetProperty(ref _pillFlashTone, value);
    }

    public SolidColorBrush ConnectionBrush => _connectionState switch
    {
        StreamConnectionState.Connected => BrushConnected,
        StreamConnectionState.Reconnecting => BrushWarn,
        _ => BrushDisconnected
    };

    public string ConnectionTooltip => $"{ConnectionLabel} ({_settings.AdminBaseUrl})";

    public string PillHeaderTooltip => $"通道：{ConnectionTooltip}\n日志：{PillLogStatusTooltip}\n今日：{ActiveProfile} · {TodayToolCalls} 次调用";

    public AuditLogItemViewModel? HighlightedEntry =>
        Entries.FirstOrDefault(e => e.IsRunning) ?? Entries.FirstOrDefault();

    public bool PillLogIsRunning => HighlightedEntry?.IsRunning == true;

    public SolidColorBrush PillBottomLogBrush
    {
        get
        {
            var current = HighlightedEntry;
            if (current is null) return BrushMutedLine;
            if (current.IsRunning) return BrushRunning;
            if (current.IsFailed || string.Equals(current.Level, "error", StringComparison.OrdinalIgnoreCase)) return BrushDisconnected;
            if (string.Equals(current.Level, "warn", StringComparison.OrdinalIgnoreCase)) return BrushWarn;
            return BrushConnected;
        }
    }

    public Brush PillBottomLogGlowBrush
    {
        get
        {
            var current = HighlightedEntry;
            if (current is null) return BottomGlowIdle;
            if (current.IsRunning) return BottomGlowRunning;
            if (current.IsFailed || string.Equals(current.Level, "error", StringComparison.OrdinalIgnoreCase)) return BottomGlowFail;
            if (string.Equals(current.Level, "warn", StringComparison.OrdinalIgnoreCase)) return BottomGlowWarn;
            return BottomGlowOk;
        }
    }

    public string PillLogStatusTooltip
    {
        get
        {
            var current = HighlightedEntry;
            if (current is null) return "暂无审计日志记录";
            if (current.IsRunning) return $"最新日志执行中：{current.DisplayTool}";
            if (current.IsFailed) return $"最新日志失败：{current.DisplayTool}";
            if (string.Equals(current.Level, "warn", StringComparison.OrdinalIgnoreCase))
            {
                return $"最新日志警告：{current.DisplayTool}";
            }
            return $"最新日志成功：{current.DisplayTool}";
        }
    }

    public string PillPrimaryText
    {
        get
        {
            var current = HighlightedEntry;
            if (current is null)
            {
                return IsConnected ? "Super MCP Hub · 实时监视中" : "Super MCP Hub · 等待连接";
            }

            return current.IsRunning
                ? (RunningCount > 1 ? $"{current.DisplayTool} (+{RunningCount - 1})" : current.DisplayTool)
                : current.DisplayTool;
        }
    }

    public string PillSecondaryText
    {
        get
        {
            var current = HighlightedEntry;

            if (_connectionState == StreamConnectionState.Reconnecting)
            {
                return current is not null
                    ? $"重连中 · {current.DisplayTime} · {current.DisplayMeta}"
                    : $"重连中 · {_settings.AdminBaseUrl}";
            }

            if (!IsConnected)
            {
                return current is not null
                    ? $"离线 · {current.DisplayTime} · {current.DisplayMeta}"
                    : $"离线 · {_settings.AdminBaseUrl}";
            }

            if (current is null)
            {
                return $"{ActiveProfile} · 今日 {TodayToolCalls} 次调用";
            }

            if (current.IsRunning)
            {
                return $"{current.DisplayTime} · {current.DisplayMeta} · 执行中";
            }

            return $"{current.DisplayTime} · {current.DisplayMeta}";
        }
    }

    public string PillDurationText => HighlightedEntry?.DurationText ?? string.Empty;

    public SolidColorBrush PillDurationBrush => HighlightedEntry?.DurationBrush ?? BrushConnected;

    public TrayVisualState CurrentTrayState =>
        !IsConnected ? TrayVisualState.Disconnected
        : HasRunning ? TrayVisualState.Running
        : FailureCount > 0 ? TrayVisualState.Error
        : TrayVisualState.Connected;

    public string TrayTooltip =>
        !IsConnected ? $"Super MCP Hub (未连接 {_settings.AdminBaseUrl})"
        : HasRunning ? $"Super MCP Hub · {RunningCount} 条执行中 ({HighlightedEntry?.DisplayTool})"
        : $"Super MCP Hub · 已连接 · 今日 {TodayToolCalls} 次调用";

    public async Task InitializeAsync()
    {
        var alive = await _hubProcessManager.ProbeHealthAsync(_settings.AdminBaseUrl);
        if (!alive && _settings.AutoStartHub && !string.IsNullOrWhiteSpace(_settings.RepoRoot))
        {
            await _hubProcessManager.StartAsync(_settings.RepoRoot, _settings.AdminBaseUrl);
        }

        await LoadHistoryAsync();
        await RefreshStatusAsync();
        _streamClient.Start();
        _statusPollTimer.Start();
    }

    public async Task LoadHistoryAsync()
    {
        var data = await _streamClient.FetchRecentLogsAsync(60);
        if (data is null) return;

        await _dispatcher.InvokeAsync(() =>
        {
            Entries.Clear();
            _entryIndex.Clear();

            var nowServer = NowServerEpochMs();
            long maxId = -1;
            foreach (var dto in data.Entries.Take(MaxVisibleEntries))
            {
                if (dto.Id.HasValue && dto.Id.Value > maxId)
                {
                    maxId = dto.Id.Value;
                }

                var vm = new AuditLogItemViewModel(dto, nowServer);
                Entries.Add(vm);
                _entryIndex[dto.EntryKey] = vm;
            }

            _highestSeenId = maxId;
            RecomputeStats();
            RefreshPillSummary();
        });
    }

    public async Task RefreshStatusAsync()
    {
        await _hubProcessManager.ProbeHealthAsync(_settings.AdminBaseUrl);
        var status = await _streamClient.FetchStatusAsync();
        if (status is null) return;

        await _dispatcher.InvokeAsync(() =>
        {
            if (!string.IsNullOrWhiteSpace(status.ActiveProfile))
            {
                ActiveProfile = status.ActiveProfile!;
            }

            if (status.Today is not null)
            {
                TodayToolCalls = status.Today.ToolCalls;
            }

            StateChangedForTray?.Invoke();
        });
    }

    public void ApplySettings(WidgetSettings updated)
    {
        var urlChanged = !string.Equals(_settings.AdminBaseUrl, updated.AdminBaseUrl, StringComparison.OrdinalIgnoreCase);
        _settings.AdminBaseUrl = SettingsStore.NormalizeBaseUrl(updated.AdminBaseUrl);
        _settings.RepoRoot = updated.RepoRoot.Trim();
        _settings.AutoStartHub = updated.AutoStartHub;
        _settings.AlwaysOnTop = updated.AlwaysOnTop;
        _settings.ClickThrough = updated.ClickThrough;
        _settings.LockPosition = updated.LockPosition;
        _settings.WindowOpacity = Math.Clamp(updated.WindowOpacity, 0.55, 1.0);

        SaveSettings();

        OnPropertyChanged(nameof(AlwaysOnTop));
        OnPropertyChanged(nameof(ClickThrough));
        OnPropertyChanged(nameof(LockPosition));
        OnPropertyChanged(nameof(WindowOpacity));
        RefreshPillSummary();
        StateChangedForTray?.Invoke();

        if (urlChanged)
        {
            _streamClient.UpdateBaseUrl(_settings.AdminBaseUrl);
            _ = LoadHistoryAsync();
            _ = RefreshStatusAsync();
        }
    }

    public void SaveWindowPosition(double left, double top)
    {
        _settings.WindowLeft = left;
        _settings.WindowTop = top;
        SaveSettings();
    }

    public async Task<(bool Ok, string Message)> StartOrRestartHubAsync()
    {
        var result = _hubProcessManager.IsManagedRunning
            ? await _hubProcessManager.RestartAsync(_settings.RepoRoot, _settings.AdminBaseUrl)
            : await _hubProcessManager.StartAsync(_settings.RepoRoot, _settings.AdminBaseUrl);

        if (result.Ok)
        {
            await LoadHistoryAsync();
            await RefreshStatusAsync();
        }

        return result;
    }

    public void StopManagedHub()
    {
        _hubProcessManager.StopManaged();
    }

    public void OpenWebConsole()
    {
        try
        {
            Process.Start(new ProcessStartInfo
            {
                FileName = $"{_settings.AdminBaseUrl}/#/logs",
                UseShellExecute = true
            });
        }
        catch
        {
            // Ignore browser launch error.
        }
    }

    private void TogglePause()
    {
        if (IsPaused)
        {
            IsPaused = false;
            var batch = _pauseBuffer.ToArray();
            _pauseBuffer.Clear();
            PausedBufferCount = 0;
            foreach (var item in batch)
            {
                IngestEntryOnUi(item, animate: true);
            }
        }
        else
        {
            IsPaused = true;
        }
    }

    private void ClearView()
    {
        Entries.Clear();
        _entryIndex.Clear();
        RecomputeStats();
        RefreshPillSummary();
    }

    private void OnServerClockSynced(long serverNowMs)
    {
        Interlocked.Exchange(ref _serverClockOffsetMs, serverNowMs - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    }

    private long NowServerEpochMs() =>
        DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + Interlocked.Read(ref _serverClockOffsetMs);

    private void OnConnectionStateChanged(StreamConnectionState state, string message)
    {
        _dispatcher.BeginInvoke(() =>
        {
            ConnectionState = state;
            ConnectionLabel = message;
        });
    }

    private void OnConnectionChanged(bool connected, string message)
    {
        _dispatcher.BeginInvoke(() =>
        {
            IsConnected = connected;
            ConnectionLabel = message;
            if (connected)
            {
                _ = RefreshStatusAsync();
            }
        });
    }

    private void OnHubProcessStateChanged(HubHostMode mode, string message)
    {
        _dispatcher.BeginInvoke(() =>
        {
            HubHostMode = mode;
            HubHostStatus = message;
        });
    }

    private void OnAuditReceived(AuditLogDto dto)
    {
        _dispatcher.BeginInvoke(() =>
        {
            if (IsPaused)
            {
                _pauseBuffer.Add(dto);
                if (_pauseBuffer.Count > MaxPauseBuffer)
                {
                    _pauseBuffer.RemoveRange(0, _pauseBuffer.Count - MaxPauseBuffer);
                }

                PausedBufferCount = _pauseBuffer.Count;
                return;
            }

            IngestEntryOnUi(dto, animate: true);
        });
    }

    private void IngestEntryOnUi(AuditLogDto dto, bool animate)
    {
        var nowServer = NowServerEpochMs();
        var key = dto.EntryKey;

        if (_entryIndex.TryGetValue(key, out var existing))
        {
            var wasRunning = existing.IsRunning;
            existing.UpdateFrom(dto, nowServer);

            if (animate && wasRunning && !dto.IsRunning)
            {
                var elapsedSinceLastFlash = existing.LastFlashStartedAt.HasValue
                    ? (DateTimeOffset.UtcNow - existing.LastFlashStartedAt.Value).TotalMilliseconds
                    : double.MaxValue;

                if (elapsedSinceLastFlash >= FinishReflashMinAgeMs)
                {
                    existing.TriggerFlash(slideIn: false);
                    TriggerPillFlash(AuditLogItemViewModel.ResolveFlashTone(dto));
                }
            }

            if (dto.Id.HasValue && dto.Id.Value > _highestSeenId)
            {
                _highestSeenId = dto.Id.Value;
            }

            RecomputeStats();
            RefreshPillSummary();
            return;
        }

        var isTrulyFresh = animate && (!dto.Id.HasValue || dto.Id.Value > _highestSeenId);
        if (dto.Id.HasValue && dto.Id.Value > _highestSeenId)
        {
            _highestSeenId = dto.Id.Value;
        }

        var vm = new AuditLogItemViewModel(dto, nowServer);
        Entries.Insert(0, vm);
        _entryIndex[key] = vm;

        while (Entries.Count > MaxVisibleEntries)
        {
            var removed = Entries[^1];
            Entries.RemoveAt(Entries.Count - 1);
            _entryIndex.Remove(removed.EntryKey);
        }

        if (isTrulyFresh)
        {
            if (string.Equals(dto.Event, "tools/call", StringComparison.OrdinalIgnoreCase))
            {
                TodayToolCalls++;
            }

            vm.TriggerFlash(slideIn: true);
            TriggerPillFlash(AuditLogItemViewModel.ResolveFlashTone(dto));
        }

        RecomputeStats();
        RefreshPillSummary();
    }

    private void TriggerPillFlash(FlashTone tone)
    {
        PillFlashTone = tone;
        PillFlashToken++;
    }

    private void RecomputeStats()
    {
        var running = 0;
        var failed = 0;
        foreach (var item in Entries)
        {
            if (item.IsRunning) running++;
            else if (!item.Ok) failed++;
        }

        RunningCount = running;
        FailureCount = failed;

        if (running > 0)
        {
            if (!_liveClockTimer.IsEnabled)
            {
                _liveClockTimer.Start();
            }
        }
        else if (_liveClockTimer.IsEnabled)
        {
            _liveClockTimer.Stop();
        }
    }

    private void TickRunningEntries()
    {
        var nowServer = NowServerEpochMs();
        var anyRunning = false;
        foreach (var item in Entries)
        {
            if (item.IsRunning)
            {
                item.RefreshElapsed(nowServer);
                anyRunning = true;
            }
        }

        if (anyRunning)
        {
            OnPropertyChanged(nameof(PillDurationText));
        }
        else
        {
            _liveClockTimer.Stop();
        }
    }

    private void RefreshPillSummary()
    {
        OnPropertyChanged(nameof(HighlightedEntry));
        OnPropertyChanged(nameof(PillLogIsRunning));
        OnPropertyChanged(nameof(PillBottomLogBrush));
        OnPropertyChanged(nameof(PillBottomLogGlowBrush));
        OnPropertyChanged(nameof(PillLogStatusTooltip));
        OnPropertyChanged(nameof(ConnectionTooltip));
        OnPropertyChanged(nameof(PillHeaderTooltip));
        OnPropertyChanged(nameof(PillPrimaryText));
        OnPropertyChanged(nameof(PillSecondaryText));
        OnPropertyChanged(nameof(PillDurationText));
        OnPropertyChanged(nameof(PillDurationBrush));
        StateChangedForTray?.Invoke();
    }

    private void SaveSettings() => _settingsStore.Save(_settings);

    private static SolidColorBrush Freeze(Color color)
    {
        var brush = new SolidColorBrush(color);
        brush.Freeze();
        return brush;
    }

    private static LinearGradientBrush FreezeVerticalGlow(Color bottomColor)
    {
        var brush = new LinearGradientBrush(Colors.Transparent, bottomColor, new System.Windows.Point(0.5, 0), new System.Windows.Point(0.5, 1));
        brush.Freeze();
        return brush;
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _liveClockTimer.Stop();
        _statusPollTimer.Stop();
        _streamClient.ConnectionChanged -= OnConnectionChanged;
        _streamClient.ConnectionStateChanged -= OnConnectionStateChanged;
        _streamClient.AuditReceived -= OnAuditReceived;
        _streamClient.ServerClockSynced -= OnServerClockSynced;
        _hubProcessManager.StateChanged -= OnHubProcessStateChanged;
    }
}
