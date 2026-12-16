using System.Text.Json;
using System.Windows.Media;
using SuperMcpHub.Desktop.Models;
using Color = System.Windows.Media.Color;

namespace SuperMcpHub.Desktop.ViewModels;

public sealed class AuditLogItemViewModel : ObservableObject
{
    private static readonly SolidColorBrush BrushRunning = Freeze(Color.FromRgb(0x38, 0xBD, 0xF8));
    private static readonly SolidColorBrush BrushOk = Freeze(Color.FromRgb(0x3F, 0xB9, 0x50));
    private static readonly SolidColorBrush BrushWarn = Freeze(Color.FromRgb(0xE3, 0xB3, 0x41));
    private static readonly SolidColorBrush BrushFail = Freeze(Color.FromRgb(0xFF, 0x7B, 0x72));
    private static readonly SolidColorBrush BrushMuted = Freeze(Color.FromRgb(0x6E, 0x76, 0x81));
    private static readonly SolidColorBrush BrushAccent = Freeze(Color.FromRgb(0x2F, 0x81, 0xF7));

    private AuditLogDto _dto;
    private long? _liveElapsedMs;
    private bool _isExpanded;
    private int _flashToken;
    private FlashTone _flashTone = FlashTone.None;
    private bool _flashSlideIn;
    private string? _formattedArgsCache;

    public AuditLogItemViewModel(AuditLogDto dto, long nowServerEpochMs)
    {
        _dto = dto;
        RefreshElapsed(nowServerEpochMs);
    }

    public string EntryKey => _dto.EntryKey;
    public long? Id => _dto.Id;
    public long Ts => _dto.Ts;
    public bool IsRunning => _dto.IsRunning;
    public bool Ok => _dto.Ok;
    public bool IsFailed => !_dto.IsRunning && !_dto.Ok;
    public string Level => _dto.Level;
    public string EventName => _dto.Event;
    public string? ServerId => _dto.ServerId;
    public string? Profile => _dto.Profile;
    public string? ResultSummary => _dto.ResultSummary;
    public string? ErrorText => _dto.Error;
    public string? ArgsRedacted => _dto.ArgsRedacted;

    public string DisplayId => _dto.Id.HasValue ? _dto.Id.Value.ToString() : "—";
    public string DisplayTool => string.IsNullOrWhiteSpace(_dto.ToolName) ? _dto.Event : _dto.ToolName!;
    public string DisplayTime => DateTimeOffset.FromUnixTimeMilliseconds(_dto.Ts).ToLocalTime().ToString("HH:mm:ss.fff");
    public string DisplayLevel => _dto.Level.ToUpperInvariant();
    public string DisplayMeta => !string.IsNullOrWhiteSpace(_dto.ServerId)
        ? $"{_dto.Profile ?? "default"} · {_dto.ServerId}"
        : (_dto.Profile ?? "default");

    public string StatusGlyph => IsRunning ? "◌" : Ok ? "✓" : "✕";
    public string StatusTooltip => IsRunning ? "执行中" : Ok ? "成功" : "失败";

    public SolidColorBrush StatusBrush => IsRunning ? BrushRunning : Ok ? BrushOk : BrushFail;

    public SolidColorBrush LevelBrush => Level switch
    {
        "error" => BrushFail,
        "warn" => BrushWarn,
        "debug" => BrushMuted,
        _ => BrushAccent
    };

    public string DurationText
    {
        get
        {
            var ms = IsRunning ? _liveElapsedMs : _dto.DurationMs;
            return ms.HasValue ? $"{ms.Value}ms" : "—";
        }
    }

    public SolidColorBrush DurationBrush
    {
        get
        {
            if (IsRunning) return BrushRunning;
            if (!_dto.DurationMs.HasValue) return BrushMuted;
            if (_dto.DurationMs.Value <= 50) return BrushOk;
            if (_dto.DurationMs.Value <= 150) return BrushWarn;
            return BrushFail;
        }
    }

    public bool HasArgs => !string.IsNullOrWhiteSpace(_dto.ArgsRedacted);
    public bool HasSummary => !string.IsNullOrWhiteSpace(_dto.ResultSummary);
    public bool HasError => !string.IsNullOrWhiteSpace(_dto.Error);
    public bool ShowPendingBanner => IsRunning && !HasSummary && !HasError;

    public string FormattedArgs
    {
        get
        {
            if (_formattedArgsCache is not null) return _formattedArgsCache;
            if (string.IsNullOrWhiteSpace(_dto.ArgsRedacted)) return string.Empty;
            try
            {
                using var doc = JsonDocument.Parse(_dto.ArgsRedacted);
                _formattedArgsCache = JsonSerializer.Serialize(doc.RootElement, new JsonSerializerOptions
                {
                    WriteIndented = true
                });
            }
            catch
            {
                _formattedArgsCache = _dto.ArgsRedacted;
            }

            return _formattedArgsCache;
        }
    }

    public bool IsExpanded
    {
        get => _isExpanded;
        set => SetProperty(ref _isExpanded, value);
    }

    public int FlashToken
    {
        get => _flashToken;
        private set => SetProperty(ref _flashToken, value);
    }

    public FlashTone FlashTone
    {
        get => _flashTone;
        private set => SetProperty(ref _flashTone, value);
    }

    public bool FlashSlideIn
    {
        get => _flashSlideIn;
        private set => SetProperty(ref _flashSlideIn, value);
    }

    public DateTimeOffset? LastFlashStartedAt { get; private set; }

    public void UpdateFrom(AuditLogDto incoming, long nowServerEpochMs)
    {
        // Never allow a stale running frame to overwrite a finalized entry.
        if (!_dto.IsRunning && incoming.IsRunning)
        {
            return;
        }

        _dto = incoming;
        _formattedArgsCache = null;
        RefreshElapsed(nowServerEpochMs);

        OnPropertyChanged(nameof(IsRunning));
        OnPropertyChanged(nameof(Ok));
        OnPropertyChanged(nameof(IsFailed));
        OnPropertyChanged(nameof(Level));
        OnPropertyChanged(nameof(ServerId));
        OnPropertyChanged(nameof(Profile));
        OnPropertyChanged(nameof(ResultSummary));
        OnPropertyChanged(nameof(ErrorText));
        OnPropertyChanged(nameof(ArgsRedacted));
        OnPropertyChanged(nameof(DisplayTool));
        OnPropertyChanged(nameof(DisplayLevel));
        OnPropertyChanged(nameof(DisplayMeta));
        OnPropertyChanged(nameof(StatusGlyph));
        OnPropertyChanged(nameof(StatusTooltip));
        OnPropertyChanged(nameof(StatusBrush));
        OnPropertyChanged(nameof(LevelBrush));
        OnPropertyChanged(nameof(DurationText));
        OnPropertyChanged(nameof(DurationBrush));
        OnPropertyChanged(nameof(HasArgs));
        OnPropertyChanged(nameof(HasSummary));
        OnPropertyChanged(nameof(HasError));
        OnPropertyChanged(nameof(ShowPendingBanner));
        OnPropertyChanged(nameof(FormattedArgs));
    }

    public void RefreshElapsed(long nowServerEpochMs)
    {
        if (!IsRunning) return;
        var next = Math.Max(0, nowServerEpochMs - _dto.Ts);
        if (_liveElapsedMs != next)
        {
            _liveElapsedMs = next;
            OnPropertyChanged(nameof(DurationText));
        }
    }

    public void TriggerFlash(bool slideIn)
    {
        FlashTone = ResolveFlashTone(_dto);
        FlashSlideIn = slideIn;
        LastFlashStartedAt = DateTimeOffset.UtcNow;
        var token = ++_flashToken;
        OnPropertyChanged(nameof(FlashToken));

        // Clear tone after the 1.2s animation finishes so expanding the drawer later
        // never replays stale flashes on historical rows.
        _ = ClearFlashToneLaterAsync(token);
    }

    private async Task ClearFlashToneLaterAsync(int expectedToken)
    {
        await Task.Delay(1350);
        if (_flashToken == expectedToken && FlashTone != FlashTone.None)
        {
            FlashTone = FlashTone.None;
        }
    }

    public static FlashTone ResolveFlashTone(AuditLogDto dto)
    {
        if (dto.IsRunning) return FlashTone.Running;
        if (!dto.Ok || string.Equals(dto.Level, "error", StringComparison.OrdinalIgnoreCase)) return FlashTone.Fail;
        if (string.Equals(dto.Level, "warn", StringComparison.OrdinalIgnoreCase)) return FlashTone.Warn;
        return FlashTone.Ok;
    }

    private static SolidColorBrush Freeze(Color color)
    {
        var brush = new SolidColorBrush(color);
        brush.Freeze();
        return brush;
    }
}
