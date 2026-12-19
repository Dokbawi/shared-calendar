using System.ComponentModel;
using System.Diagnostics;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace SharedCalendar.Desktop;

internal sealed class DesktopUpdater(string root, byte[] publicKey, Version version)
{
    internal const string WindowArgument = "--desktop-update-window";
    private static readonly TimeSpan startupGrace = TimeSpan.FromSeconds(2);
    private static readonly JsonSerializerOptions storageJson = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    internal Version Version { get; } = version;
    private string StagePath => Path.Combine(root, "staged.json");
    private string ActivePath => Path.Combine(root, "active.json");
    private string PendingPath => Path.Combine(root, "pending.txt");
    private string BlockPath(Version release) => Path.Combine(root, $"failed-{release}");

    private sealed record StoredRelease(ReleaseEnvelope Release, string Package);

    internal static DesktopUpdater? Create(CalendarAddress address, string data)
    {
        if (address.PreviewFolder is not null || address.Start is null) return null;
        var assembly = typeof(DesktopUpdater).Assembly;
        var encodedKey = assembly.GetCustomAttributes<AssemblyMetadataAttribute>()
            .SingleOrDefault(item => item.Key == "DesktopUpdatePublicKey")?.Value;
        if (string.IsNullOrEmpty(encodedKey)) return null;
        try
        {
            using var key = DesktopRelease.OpenKey(Convert.FromBase64String(encodedKey));
            var publicKey = key.ExportSubjectPublicKeyInfo();
            var origin = Encoding.UTF8.GetBytes($"{address.Start.IdnHost.ToLowerInvariant()}:{address.Start.Port}");
            var scope = Convert.ToHexString(SHA256.HashData([.. publicKey, .. origin]).AsSpan(0, 16));
            var version = DesktopRelease.ParseVersion(assembly.GetName().Version!.ToString(3));
            return new DesktopUpdater(Path.Combine(data, "Updates", scope), publicKey, version);
        }
        catch (Exception error) when (IsUpdateError(error))
        {
            Log(error);
            return null;
        }
    }

    internal DesktopRelease Check(ReleaseEnvelope envelope) => DesktopRelease.Verify(envelope, publicKey);
    internal bool IsBlocked(DesktopRelease release) => File.Exists(BlockPath(release.Version));

    internal void Stage(ReleaseEnvelope envelope, DesktopRelease release, string package)
    {
        RequireNewer(release);
        var bytes = release.VerifyPackage(package);
        var temporary = CreateRuntime();
        try
        {
            release.Extract(bytes, temporary);
            WriteAtomic(StagePath, JsonSerializer.Serialize(new StoredRelease(envelope, package), storageJson));
        }
        finally
        {
            CleanRuntime(temporary);
        }
    }

    internal void Queue(DesktopRelease release)
    {
        RequireNewer(release);
        var stored = ReadBundle(StagePath);
        if (stored.Release != release)
            throw new InvalidDataException("The requested desktop release has not been staged.");
        WriteAtomic(PendingPath, release.Sha256);
    }

    private void RequireNewer(DesktopRelease release)
    {
        if (release.Version <= Version) throw new InvalidDataException("Desktop release is not newer.");
    }

    internal void RunLauncher(string baseline, string instanceName, TimeSpan startupTimeout)
    {
        var active = TryReadBundle(ActivePath, Version);
        var currentVersion = active?.Release.Version ?? Version;
        while (true)
        {
            using var trial = TryPending(currentVersion, instanceName, startupTimeout, out var accepted, out var pendingUnreadable);
            if (trial is not null)
            {
                active = accepted;
                currentVersion = active!.Value.Release.Version;
                trial.Process.WaitForExit();
            }
            else
            {
                using var current = active is { } previous ? TryStart(previous, instanceName) : null;
                if (current is not null)
                {
                    current.Process.WaitForExit();
                    if (current.Process.ExitCode != 0 && !current.Ready.WaitOne(0)) active = null;
                }
                else active = null;

                // An accepted copy might have become unavailable since it last ran.
                if (active is null)
                {
                    currentVersion = Version;
                    using var original = Start(baseline, instanceName);
                    original.Process.WaitForExit();
                }
            }
            if (pendingUnreadable || !File.Exists(PendingPath)) return;
        }
    }

    private RunningApp? TryPending(Version current, string instanceName, TimeSpan timeout,
        out (StoredRelease Stored, DesktopRelease Release, byte[] Package)? accepted, out bool pendingUnreadable)
    {
        accepted = null;
        pendingUnreadable = false;
        if (!File.Exists(PendingPath)) return null;
        RunningApp? trial = null;
        try
        {
            pendingUnreadable = true;
            string expected;
            try { expected = ReadText(PendingPath, 64); }
            finally
            {
                // Consume the request before running it. A crash falls back on the next launch.
                File.Delete(PendingPath);
                pendingUnreadable = false;
            }
            var staged = ReadBundle(StagePath);
            if (staged.Release.Version <= current || staged.Release.Sha256 != expected)
                return null;
            var blocked = BlockPath(staged.Release.Version);
            WriteAtomic(blocked, string.Empty);
            trial = TryStart(staged, instanceName);
            if (trial is null || !WaitUntilReady(trial, timeout)) return null;
            // A ready window can still crash while startup work finishes. Keep the previous release
            // until this interval passes or the ready app closes normally.
            if (trial.Process.WaitForExit(startupGrace) && trial.Process.ExitCode != 0) return null;
            try
            {
                if (!WriteAtomic(ActivePath, JsonSerializer.Serialize(staged.Stored, storageJson), trial.Process))
                    return null;
                File.Delete(blocked);
            }
            catch (Exception error) when (IsUpdateError(error))
            {
                Log(error);
            }
            accepted = staged;
            return trial;
        }
        catch (Exception error) when (IsUpdateError(error))
        {
            Log(error);
            return null;
        }
        finally
        {
            if (trial is not null && accepted is null)
            {
                using (trial)
                {
                    if (!trial.Process.HasExited)
                    {
                        try { trial.Process.Kill(entireProcessTree: true); }
                        catch (InvalidOperationException) when (trial.Process.HasExited) { }
                        trial.Process.WaitForExit();
                    }
                }
            }
        }
    }

    private static bool WaitUntilReady(RunningApp app, TimeSpan timeout)
    {
        var watch = Stopwatch.StartNew();
        while (watch.Elapsed < timeout)
        {
            if (app.Ready.WaitOne(100)) return true;
            if (app.Process.HasExited) break;
        }
        return app.Ready.WaitOne(0);
    }

    private RunningApp? TryStart((StoredRelease Stored, DesktopRelease Release, byte[] Package) bundle, string instanceName)
    {
        string? temporary = null;
        try
        {
            temporary = CreateRuntime();
            bundle.Release.Extract(bundle.Package, temporary);
            var app = Start(Path.Combine(temporary, DesktopRelease.Executable), instanceName, temporary);
            temporary = null;
            return app;
        }
        catch (Exception error) when (IsUpdateError(error))
        {
            Log(error);
            return null;
        }
        finally
        {
            if (temporary is not null) CleanRuntime(temporary);
        }
    }

    private RunningApp Start(string executable, string instanceName, string? runtime = null)
    {
        var token = Guid.NewGuid().ToString("N");
        var ready = new EventWaitHandle(false, EventResetMode.ManualReset, ReadyName(instanceName, token), out var created);
        try
        {
            if (!created) throw new IOException("Desktop startup event already exists.");
            var info = new ProcessStartInfo(executable)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                WorkingDirectory = Path.GetDirectoryName(executable)!
            };
            info.ArgumentList.Add(WindowArgument);
            info.ArgumentList.Add(token);
            var process = Process.Start(info) ?? throw new IOException("Desktop process did not start.");
            return new RunningApp(process, ready, runtime);
        }
        catch
        {
            ready.Dispose();
            throw;
        }
    }

    internal string ReadyName(string instanceName, string token) =>
        $"{instanceName}.Ready.{Path.GetFileName(root)}.{token}";

    private sealed class RunningApp(Process process, EventWaitHandle ready, string? runtime) : IDisposable
    {
        internal Process Process { get; } = process;
        internal EventWaitHandle Ready { get; } = ready;

        public void Dispose()
        {
            var exited = Process.HasExited;
            Process.Dispose();
            Ready.Dispose();
            if (exited && runtime is not null) CleanRuntime(runtime);
        }
    }

    private (StoredRelease Stored, DesktopRelease Release, byte[] Package)? TryReadBundle(string file, Version minimum)
    {
        try
        {
            if (!File.Exists(file)) return null;
            var bundle = ReadBundle(file);
            return bundle.Release.Version > minimum ? bundle : null;
        }
        catch (Exception error) when (IsUpdateError(error))
        {
            Log(error);
            return null;
        }
    }

    private (StoredRelease Stored, DesktopRelease Release, byte[] Package) ReadBundle(string file)
    {
        var stored = JsonSerializer.Deserialize<StoredRelease>(ReadText(file, DesktopRelease.MaxPackageText + 4096));
        if (stored?.Release is null) throw new InvalidDataException("Missing desktop release.");
        var release = Check(stored.Release);
        return (stored, release, release.VerifyPackage(stored.Package));
    }

    private static string ReadText(string file, int limit)
    {
        RejectLink(Path.GetDirectoryName(file)!);
        RejectLink(file);
        using var input = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
        if (input.Length > limit) throw new InvalidDataException("Desktop update record exceeds the limit.");
        using var reader = new StreamReader(input, Encoding.UTF8);
        return reader.ReadToEnd();
    }

    private string CreateRuntime()
    {
        EnsureRoot();
        var path = Path.Combine(root, "r-" + Convert.ToHexString(RandomNumberGenerator.GetBytes(8)));
        if (Path.Combine(path, DesktopRelease.Executable).Length >= 260)
            throw new PathTooLongException("Desktop update runtime path exceeds the Windows launch limit.");
        Directory.CreateDirectory(path);
        RejectLink(path);
        return path;
    }

    private static void CleanRuntime(string path)
    {
        try { Directory.Delete(path, recursive: true); }
        catch (Exception error) when (IsUpdateError(error)) { Log(error); }
    }

    private void EnsureRoot()
    {
        Directory.CreateDirectory(root);
        RejectLink(Path.GetDirectoryName(root)!);
        RejectLink(root);
    }

    private static void RejectLink(string path)
    {
        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            throw new InvalidDataException("Unexpected link in desktop update storage.");
    }

    private bool WriteAtomic(string file, string text, Process? startingApp = null)
    {
        EnsureRoot();
        var temporary = Path.Combine(root, ".write-" + Guid.NewGuid().ToString("N"));
        try
        {
            using (var output = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                output.Write(Encoding.UTF8.GetBytes(text));
                output.Flush(flushToDisk: true);
            }
            if (startingApp is not null && startingApp.HasExited && startingApp.ExitCode != 0)
                return false;
            File.Move(temporary, file, overwrite: true);
            return true;
        }
        finally
        {
            File.Delete(temporary);
        }
    }

    internal static bool IsUpdateError(Exception error) => error is
        IOException or UnauthorizedAccessException or InvalidDataException or CryptographicException or
        FormatException or JsonException or KeyNotFoundException or InvalidOperationException or
        ArgumentException or BadImageFormatException or Win32Exception;

    internal static void Log(Exception error) =>
        Debug.WriteLine($"Desktop update: {error.GetType().Name} (0x{error.HResult:X8})");
}
