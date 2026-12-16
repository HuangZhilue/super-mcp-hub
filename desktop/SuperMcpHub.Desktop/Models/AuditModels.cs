using System.Text.Json.Serialization;

namespace SuperMcpHub.Desktop.Models;

public sealed record AuditLogDto
{
    [JsonPropertyName("id")]
    public long? Id { get; init; }

    [JsonPropertyName("ts")]
    public long Ts { get; init; }

    [JsonPropertyName("status")]
    public string? Status { get; init; }

    [JsonPropertyName("level")]
    public string Level { get; init; } = "info";

    [JsonPropertyName("event")]
    public string Event { get; init; } = string.Empty;

    [JsonPropertyName("toolName")]
    public string? ToolName { get; init; }

    [JsonPropertyName("serverId")]
    public string? ServerId { get; init; }

    [JsonPropertyName("profile")]
    public string? Profile { get; init; }

    [JsonPropertyName("clientId")]
    public string? ClientId { get; init; }

    [JsonPropertyName("ip")]
    public string? Ip { get; init; }

    [JsonPropertyName("ok")]
    public bool Ok { get; init; } = true;

    [JsonPropertyName("durationMs")]
    public long? DurationMs { get; init; }

    [JsonPropertyName("argsRedacted")]
    public string? ArgsRedacted { get; init; }

    [JsonPropertyName("resultSummary")]
    public string? ResultSummary { get; init; }

    [JsonPropertyName("error")]
    public string? Error { get; init; }

    public bool IsRunning => string.Equals(Status, "running", StringComparison.OrdinalIgnoreCase);

    public string EntryKey => Id.HasValue
        ? $"id:{Id.Value}"
        : $"ts:{Ts}:{ToolName ?? string.Empty}:{Event}";
}

public sealed record AuditLogsResponse
{
    [JsonPropertyName("entries")]
    public List<AuditLogDto> Entries { get; init; } = [];

    [JsonPropertyName("limit")]
    public int Limit { get; init; }

    [JsonPropertyName("offset")]
    public int Offset { get; init; }

    [JsonPropertyName("now")]
    public long? Now { get; init; }
}

public sealed record SseHelloPayload
{
    [JsonPropertyName("now")]
    public long? Now { get; init; }

    [JsonPropertyName("note")]
    public string? Note { get; init; }
}

public sealed record HubStatusResponse
{
    [JsonPropertyName("now")]
    public long Now { get; init; }

    [JsonPropertyName("activeProfile")]
    public string? ActiveProfile { get; init; }

    [JsonPropertyName("codingMode")]
    public string? CodingMode { get; init; }

    [JsonPropertyName("exposeMode")]
    public string? ExposeMode { get; init; }

    [JsonPropertyName("ports")]
    public HubPortsStatus? Ports { get; init; }

    [JsonPropertyName("today")]
    public HubTodayStatus? Today { get; init; }
}

public sealed record HubPortsStatus
{
    [JsonPropertyName("gateway")]
    public int Gateway { get; init; }

    [JsonPropertyName("admin")]
    public int Admin { get; init; }

    [JsonPropertyName("gatewayStatus")]
    public int? GatewayStatus { get; init; }

    [JsonPropertyName("adminStatus")]
    public int? AdminStatus { get; init; }

    [JsonPropertyName("publicUrl")]
    public string? PublicUrl { get; init; }
}

public sealed record HubTodayStatus
{
    [JsonPropertyName("from")]
    public long From { get; init; }

    [JsonPropertyName("toolCalls")]
    public int ToolCalls { get; init; }
}

public sealed class WidgetSettings
{
    public string AdminBaseUrl { get; set; } = "http://127.0.0.1:3334";
    public string RepoRoot { get; set; } = string.Empty;
    public bool AutoStartHub { get; set; } = false;
    public bool AlwaysOnTop { get; set; } = true;
    public bool IsExpanded { get; set; } = false;
    public bool ClickThrough { get; set; } = false;
    public bool LockPosition { get; set; } = false;
    public double WindowOpacity { get; set; } = 0.94;
    public double? WindowLeft { get; set; }
    public double? WindowTop { get; set; }
}

public enum FlashTone
{
    None,
    Running,
    Ok,
    Warn,
    Fail
}

public enum HubHostMode
{
    Disconnected,
    ExternalRunning,
    ManagedStarting,
    ManagedRunning,
    ManagedError
}
