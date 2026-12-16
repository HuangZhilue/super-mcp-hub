using System.IO;
using System.Text.Json;
using SuperMcpHub.Desktop.Models;

namespace SuperMcpHub.Desktop.Services;

public sealed class SettingsStore
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = true,
        PropertyNameCaseInsensitive = true
    };

    private readonly string _settingsPath;

    public SettingsStore()
    {
        var appData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        _settingsPath = Path.Combine(appData, "SuperMcpHub", "widget-settings.json");
    }

    public WidgetSettings Load()
    {
        WidgetSettings settings;
        try
        {
            if (File.Exists(_settingsPath))
            {
                var json = File.ReadAllText(_settingsPath);
                settings = JsonSerializer.Deserialize<WidgetSettings>(json, JsonOptions) ?? new WidgetSettings();
            }
            else
            {
                settings = new WidgetSettings();
            }
        }
        catch
        {
            settings = new WidgetSettings();
        }

        if (string.IsNullOrWhiteSpace(settings.RepoRoot) || !Directory.Exists(settings.RepoRoot))
        {
            var detected = DetectRepoRoot();
            if (!string.IsNullOrWhiteSpace(detected))
            {
                settings.RepoRoot = detected;
            }
        }

        if (string.IsNullOrWhiteSpace(settings.AdminBaseUrl))
        {
            settings.AdminBaseUrl = ResolveAdminBaseUrlFromEnv(settings.RepoRoot);
        }
        else if (!File.Exists(_settingsPath) && !string.IsNullOrWhiteSpace(settings.RepoRoot))
        {
            settings.AdminBaseUrl = ResolveAdminBaseUrlFromEnv(settings.RepoRoot);
        }

        settings.AdminBaseUrl = NormalizeBaseUrl(settings.AdminBaseUrl);
        settings.WindowOpacity = Math.Clamp(settings.WindowOpacity, 0.55, 1.0);
        return settings;
    }

    public void Save(WidgetSettings settings)
    {
        try
        {
            var dir = Path.GetDirectoryName(_settingsPath);
            if (!string.IsNullOrEmpty(dir))
            {
                Directory.CreateDirectory(dir);
            }

            settings.AdminBaseUrl = NormalizeBaseUrl(settings.AdminBaseUrl);
            settings.WindowOpacity = Math.Clamp(settings.WindowOpacity, 0.55, 1.0);

            var tmpPath = _settingsPath + ".tmp";
            File.WriteAllText(tmpPath, JsonSerializer.Serialize(settings, JsonOptions));
            File.Move(tmpPath, _settingsPath, overwrite: true);
        }
        catch
        {
            // Ignore settings persistence failure to avoid interrupting widget operation.
        }
    }

    public static string NormalizeBaseUrl(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw))
        {
            return "http://127.0.0.1:3334";
        }

        var trimmed = raw.Trim().TrimEnd('/');
        if (!trimmed.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
            !trimmed.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            trimmed = "http://" + trimmed;
        }

        return Uri.TryCreate(trimmed, UriKind.Absolute, out var uri) &&
               (uri.IsLoopback || string.Equals(uri.Host, "127.0.0.1", StringComparison.OrdinalIgnoreCase))
            ? trimmed
            : "http://127.0.0.1:3334";
    }

    public static string? DetectRepoRoot()
    {
        var probeStarts = new[]
        {
            AppContext.BaseDirectory,
            Environment.CurrentDirectory
        };

        foreach (var start in probeStarts)
        {
            var dir = new DirectoryInfo(start);
            for (var depth = 0; depth < 8 && dir is not null; depth++, dir = dir.Parent)
            {
                var serverPkg = Path.Combine(dir.FullName, "server", "package.json");
                var rootPkg = Path.Combine(dir.FullName, "package.json");
                if (File.Exists(serverPkg) && File.Exists(rootPkg))
                {
                    return dir.FullName;
                }
            }
        }

        return null;
    }

    public static string ResolveAdminBaseUrlFromEnv(string? repoRoot)
    {
        var envPort = Environment.GetEnvironmentVariable("ADMIN_PORT");
        if (int.TryParse(envPort, out var parsedEnv) && parsedEnv is > 0 and < 65536)
        {
            return $"http://127.0.0.1:{parsedEnv}";
        }

        if (!string.IsNullOrWhiteSpace(repoRoot))
        {
            var envFile = Path.Combine(repoRoot, ".env");
            if (File.Exists(envFile))
            {
                try
                {
                    foreach (var rawLine in File.ReadLines(envFile))
                    {
                        var line = rawLine.Trim();
                        if (line.Length == 0 || line.StartsWith('#'))
                        {
                            continue;
                        }

                        var idx = line.IndexOf('=');
                        if (idx <= 0)
                        {
                            continue;
                        }

                        var key = line[..idx].Trim();
                        if (!string.Equals(key, "ADMIN_PORT", StringComparison.Ordinal))
                        {
                            continue;
                        }

                        var val = line[(idx + 1)..].Trim().Trim('"', '\'');
                        if (int.TryParse(val, out var port) && port is > 0 and < 65536)
                        {
                            return $"http://127.0.0.1:{port}";
                        }
                    }
                }
                catch
                {
                    // Fall back to default port 3334.
                }
            }
        }

        return "http://127.0.0.1:3334";
    }
}
