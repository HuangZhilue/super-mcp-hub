using System.IO;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using SuperMcpHub.Desktop.Models;

namespace SuperMcpHub.Desktop.Services;

public enum StreamConnectionState
{
    Offline,
    Reconnecting,
    Connected
}

public sealed class AuditStreamClient : IDisposable
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true
    };

    private readonly HttpClient _apiClient = new() { Timeout = TimeSpan.FromSeconds(5) };
    private readonly HttpClient _sseClient = new() { Timeout = Timeout.InfiniteTimeSpan };
    private CancellationTokenSource? _cts;
    private Task? _streamTask;
    private string _baseUrl;
    private bool _hasEverConnected;
    private bool _disposed;

    public AuditStreamClient(string baseUrl)
    {
        _baseUrl = SettingsStore.NormalizeBaseUrl(baseUrl);
    }

    public event Action<bool, string>? ConnectionChanged;
    public event Action<StreamConnectionState, string>? ConnectionStateChanged;
    public event Action<AuditLogDto>? AuditReceived;
    public event Action<long>? ServerClockSynced;

    public string BaseUrl => _baseUrl;

    public void UpdateBaseUrl(string baseUrl)
    {
        var normalized = SettingsStore.NormalizeBaseUrl(baseUrl);
        if (string.Equals(_baseUrl, normalized, StringComparison.OrdinalIgnoreCase))
        {
            return;
        }

        _baseUrl = normalized;
        if (_cts is not null)
        {
            Stop();
            Start();
        }
    }

    public async Task<AuditLogsResponse?> FetchRecentLogsAsync(int limit = 60, CancellationToken ct = default)
    {
        try
        {
            var url = $"{_baseUrl}/api/admin/logs?limit={Math.Clamp(limit, 1, 500)}";
            using var res = await _apiClient.GetAsync(url, ct);
            if (!res.IsSuccessStatusCode) return null;

            await using var stream = await res.Content.ReadAsStreamAsync(ct);
            var payload = await JsonSerializer.DeserializeAsync<AuditLogsResponse>(stream, JsonOptions, ct);
            if (payload?.Now is long serverNow)
            {
                ServerClockSynced?.Invoke(serverNow);
            }

            return payload;
        }
        catch
        {
            return null;
        }
    }

    public async Task<HubStatusResponse?> FetchStatusAsync(CancellationToken ct = default)
    {
        try
        {
            var url = $"{_baseUrl}/api/admin/status";
            using var res = await _apiClient.GetAsync(url, ct);
            if (!res.IsSuccessStatusCode) return null;

            await using var stream = await res.Content.ReadAsStreamAsync(ct);
            var payload = await JsonSerializer.DeserializeAsync<HubStatusResponse>(stream, JsonOptions, ct);
            if (payload is not null && payload.Now > 0)
            {
                ServerClockSynced?.Invoke(payload.Now);
            }

            return payload;
        }
        catch
        {
            return null;
        }
    }

    public void Start()
    {
        if (_disposed) return;
        Stop();
        _cts = new CancellationTokenSource();
        var token = _cts.Token;
        _streamTask = Task.Run(() => RunStreamLoopAsync(token), token);
    }

    public void Stop()
    {
        if (_cts is null) return;
        try
        {
            _cts.Cancel();
            _cts.Dispose();
        }
        catch
        {
            // Ignore cancellation race.
        }
        finally
        {
            _cts = null;
        }
    }

    private async Task RunStreamLoopAsync(CancellationToken ct)
    {
        var backoffMs = 1000;

        while (!ct.IsCancellationRequested)
        {
            var streamUrl = $"{_baseUrl}/api/admin/logs/stream";
            try
            {
                using var req = new HttpRequestMessage(HttpMethod.Get, streamUrl);
                req.Headers.Accept.ParseAdd("text/event-stream");
                req.Headers.CacheControl = new System.Net.Http.Headers.CacheControlHeaderValue { NoCache = true };

                using var res = await _sseClient.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct);
                res.EnsureSuccessStatusCode();

                backoffMs = 1000;
                _hasEverConnected = true;
                NotifyConnection(StreamConnectionState.Connected, "SSE 已连接");

                await using var stream = await res.Content.ReadAsStreamAsync(ct);
                using var reader = new StreamReader(stream, Encoding.UTF8);

                string? currentEvent = null;
                var dataBuilder = new StringBuilder();

                while (!ct.IsCancellationRequested)
                {
                    var line = await reader.ReadLineAsync(ct);
                    if (line is null)
                    {
                        break;
                    }

                    if (line.Length == 0)
                    {
                        DispatchSseFrame(currentEvent, dataBuilder.ToString());
                        currentEvent = null;
                        dataBuilder.Clear();
                        continue;
                    }

                    if (line.StartsWith(':'))
                    {
                        continue;
                    }

                    if (line.StartsWith("event:", StringComparison.Ordinal))
                    {
                        currentEvent = line[6..].Trim();
                    }
                    else if (line.StartsWith("data:", StringComparison.Ordinal))
                    {
                        var value = line.Length > 5 && line[5] == ' ' ? line[6..] : line[5..];
                        if (dataBuilder.Length > 0)
                        {
                            dataBuilder.Append('\n');
                        }

                        dataBuilder.Append(value);
                    }
                }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                var state = _hasEverConnected ? StreamConnectionState.Reconnecting : StreamConnectionState.Offline;
                var label = _hasEverConnected ? "SSE 已断开，重连中…" : $"离线 ({ex.GetType().Name})";
                NotifyConnection(state, label);
            }

            if (ct.IsCancellationRequested)
            {
                break;
            }

            var retryState = _hasEverConnected ? StreamConnectionState.Reconnecting : StreamConnectionState.Offline;
            var retryLabel = _hasEverConnected ? "SSE 已断开，重连中…" : "离线 · 等待本地 Hub";
            NotifyConnection(retryState, retryLabel);
            try
            {
                await Task.Delay(backoffMs, ct);
            }
            catch (OperationCanceledException)
            {
                break;
            }

            backoffMs = Math.Min(backoffMs * 2, 5000);
        }

        NotifyConnection(StreamConnectionState.Offline, "SSE 已停止");
    }

    private void NotifyConnection(StreamConnectionState state, string message)
    {
        ConnectionStateChanged?.Invoke(state, message);
        ConnectionChanged?.Invoke(state == StreamConnectionState.Connected, message);
    }

    private void DispatchSseFrame(string? eventName, string data)
    {
        if (string.IsNullOrWhiteSpace(data))
        {
            return;
        }

        if (string.Equals(eventName, "hello", StringComparison.OrdinalIgnoreCase))
        {
            try
            {
                var hello = JsonSerializer.Deserialize<SseHelloPayload>(data, JsonOptions);
                if (hello?.Now is long serverNow)
                {
                    ServerClockSynced?.Invoke(serverNow);
                }
            }
            catch
            {
                // Ignore malformed hello frame.
            }

            return;
        }

        if (string.Equals(eventName, "audit", StringComparison.OrdinalIgnoreCase) || string.IsNullOrEmpty(eventName))
        {
            try
            {
                var entry = JsonSerializer.Deserialize<AuditLogDto>(data, JsonOptions);
                if (entry is not null)
                {
                    AuditReceived?.Invoke(entry);
                }
            }
            catch
            {
                // Ignore malformed audit frame.
            }
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        Stop();
        _apiClient.Dispose();
        _sseClient.Dispose();
    }
}
