using System.Diagnostics;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Text.Json;
using SharedCalendar.Desktop;

return args switch
{
    ["--test", var root, var newer, var failed] => Test(root, newer, failed),
    [DesktopUpdater.WindowArgument, var token] => Window(token),
    [] => Launch(),
    _ => throw new ArgumentException("Unexpected fixture arguments.")
};

static Version CurrentVersion() => DesktopRelease.ParseVersion(Assembly.GetExecutingAssembly().GetName().Version!.ToString(3));
static string FixtureRoot() => Environment.GetEnvironmentVariable("CALENDAR_NATIVE_TEST_ROOT")!;
static string InstanceName() => Environment.GetEnvironmentVariable("CALENDAR_NATIVE_TEST_MUTEX")!;
static string ExitName(int pid) => InstanceName() + ".Exit." + pid;

static DesktopUpdater Updater(Version version) => new(Path.Combine(FixtureRoot(), "updates"),
    Convert.FromBase64String(Environment.GetEnvironmentVariable("CALENDAR_NATIVE_TEST_KEY")!), version);

static int Launch()
{
    using var instance = new DesktopInstance(InstanceName() + ".Launcher", InstanceName());
    if (!instance.IsPrimary)
    {
        instance.RequestShow();
        return 0;
    }
    Updater(CurrentVersion()).RunLauncher(Environment.ProcessPath!, InstanceName(), TimeSpan.FromSeconds(5));
    return 0;
}

static int Window(string token)
{
    using var instance = new DesktopInstance(InstanceName());
    if (!instance.IsPrimary) return 20;
    using var exit = new EventWaitHandle(false, EventResetMode.ManualReset, ExitName(Environment.ProcessId));
    using var ready = EventWaitHandle.OpenExisting(Updater(CurrentVersion()).ReadyName(InstanceName(), token));
    var version = CurrentVersion();
    var behaviorPath = Path.Combine(FixtureRoot(), $"behavior-{version}");
    var behavior = File.Exists(behaviorPath) ? File.ReadAllText(behaviorPath) : "ready";
    void Note(string status) =>
        File.AppendAllText(Path.Combine(FixtureRoot(), "runs.log"), $"{status} {version} {Environment.ProcessId}{Environment.NewLine}");

    if (behavior == "exit")
    {
        Note("exit");
        return 7;
    }
    if (behavior is "ready" or "crash-ready" or "crash-running") ready.Set();
    if (behavior == "crash-ready")
    {
        Note(behavior);
        Thread.Sleep(200);
        return 7;
    }
    instance.OnShow(() => Note("show"));
    Note(behavior);
    if (!exit.WaitOne(TimeSpan.FromSeconds(45))) return 8;
    return behavior == "crash-running" ? 7 : 0;
}

static int Test(string root, string newer, string failed)
{
    Environment.SetEnvironmentVariable("CALENDAR_NATIVE_TEST_ROOT", root);
    Environment.SetEnvironmentVariable("CALENDAR_NATIVE_TEST_MUTEX", @"Local\SharedCalendar.NativeTest." + Guid.NewGuid().ToString("N"));
    using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
    Environment.SetEnvironmentVariable("CALENDAR_NATIVE_TEST_KEY", Convert.ToBase64String(key.ExportSubjectPublicKeyInfo()));
    File.WriteAllText(Path.Combine(root, "test-public-key.txt"), Convert.ToBase64String(key.ExportSubjectPublicKeyInfo()));

    var original = CurrentVersion();
    var next = DesktopRelease.ParseVersion("0.3.1");
    var last = DesktopRelease.ParseVersion("0.3.2");
    var baseline = Updater(original);
    var newerUpdater = Updater(next);
    var originalPath = Environment.ProcessPath!;
    var originalDigest = SHA256.HashData(File.ReadAllBytes(originalPath));
    var profile = Directory.CreateDirectory(Path.Combine(root, "profile"));
    var saved = Path.Combine(profile.FullName, "calendar-session.txt");
    File.WriteAllText(saved, "synthetic session and calendar");

    var package = Package(newer);
    var envelope = Sign(key, next, package);
    var release = baseline.Check(envelope);
    Check(release.Version == next, "valid signed newer release");
    using var otherKey = ECDsa.Create(ECCurve.NamedCurves.nistP256);
    Reject(() => baseline.Check(Sign(otherKey, next, package)), "unexpected signing key");
    Reject(() => baseline.Check(envelope with { Payload = Sign(key, last, package).Payload }), "tampered payload");
    Reject(() => baseline.Stage(envelope, release, Convert.ToBase64String(package[..^1])), "truncated download");
    var modified = package.ToArray();
    modified[0] ^= 1;
    Reject(() => baseline.Stage(envelope, release, Convert.ToBase64String(modified)), "tampered ZIP bytes");
    Reject(() => baseline.Queue(release), "unstaged release");
    Reject(() => Stage(baseline, original, package), "equal version");
    Reject(() => Stage(baseline, DesktopRelease.ParseVersion("0.2.9"), package), "older version");
    Reject(() => Stage(baseline, next, Package(newer, extra: "../profile/calendar-session.txt")), "unexpected ZIP path");
    Reject(() => Stage(baseline, next, Package(newer, extra: "SharedCalendar.Desktop.exe")), "duplicate ZIP entry");
    Reject(() => Stage(baseline, next, Package(newer, omitNativeLoader: true)), "missing ZIP entry");
    Reject(() => Stage(baseline, last, package), "assembly version mismatch");

    using var launcher = StartLauncher();
    try
    {
        var first = WaitForRun("ready", original, 1);
        using (var duplicate = StartLauncher()) WaitForExit(duplicate);
        Check(WaitForRun("show", original, 1) == first, "second launch signals the existing process");

        Stage(baseline, next, package);
        Reject(() => baseline.Queue(baseline.Check(Sign(key, last, package))), "apply must match the stage");
        baseline.Queue(release);
        using (var process = Process.GetProcessById(first))
            Check(!process.HasExited, "staging and queueing preserve the running app until close");
        Close(first);
        var second = WaitForRun("ready", next, 1);
        Check(first != second, "Windows restarted into the verified apphost");

        var candidate = Package(failed);
        var candidateRelease = newerUpdater.Check(Sign(key, last, candidate));
        var behavior = Path.Combine(root, $"behavior-{last}");
        File.WriteAllText(behavior, "exit");
        Stage(newerUpdater, last, candidate);
        newerUpdater.Queue(candidateRelease);
        Close(second);
        WaitForRun("exit", last, 1);
        var recovered = WaitForRun("ready", next, 2);
        Check(recovered != second && newerUpdater.IsBlocked(candidateRelease), "startup exit rolls back and blocks auto retry");

        File.WriteAllText(behavior, "hang");
        Stage(newerUpdater, last, candidate);
        newerUpdater.Queue(candidateRelease);
        Close(recovered);
        WaitForRun("hang", last, 1);
        var timedOut = WaitForRun("ready", next, 3);
        Check(timedOut != recovered && newerUpdater.IsBlocked(candidateRelease), "startup timeout terminates the candidate and restores the previous app");

        var activePath = Path.Combine(root, "updates", "active.json");
        var previousActive = File.ReadAllBytes(activePath);
        File.WriteAllText(behavior, "crash-ready");
        Stage(newerUpdater, last, candidate);
        newerUpdater.Queue(candidateRelease);
        Close(timedOut);
        WaitForRun("crash-ready", last, 1);
        var rolledBack = WaitForRun("ready", next, 4);
        Check(rolledBack != timedOut && newerUpdater.IsBlocked(candidateRelease), "post-readiness startup crash restores the previous app and blocks auto retry");
        Check(File.ReadAllBytes(activePath).SequenceEqual(previousActive), "post-readiness startup crash preserves the active release record");

        File.WriteAllText(behavior, "crash-running");
        Stage(newerUpdater, last, candidate);
        newerUpdater.Queue(candidateRelease);
        Close(rolledBack);
        var healthy = WaitForRun("crash-running", last, 1);
        Check(SpinWait.SpinUntil(() => !newerUpdater.IsBlocked(candidateRelease), TimeSpan.FromSeconds(15)),
            "manual retry clears the failed-start block after the startup grace");
        Close(healthy);
        WaitForExit(launcher);
        Check(!newerUpdater.IsBlocked(candidateRelease), "app exit after successful startup keeps the accepted release");

        File.Delete(behavior);
        using var reopen = StartLauncher();
        try
        {
            Close(WaitForRun("ready", last, 1));
            WaitForExit(reopen);
        }
        finally { StopIfNeeded(reopen); }

        File.WriteAllText(activePath, "{truncated");
        using var fallback = StartLauncher();
        try
        {
            Close(WaitForRun("ready", original, 2));
            WaitForExit(fallback);
        }
        finally { StopIfNeeded(fallback); }
        Check(File.ReadAllText(saved) == "synthetic session and calendar", "profile data survives restart, failure and retry");
        Check(SHA256.HashData(File.ReadAllBytes(originalPath)).SequenceEqual(originalDigest), "original apphost remains intact");
    }
    finally { StopIfNeeded(launcher); }
    return 0;

    void Stage(DesktopUpdater updater, Version version, byte[] zip)
    {
        var signed = Sign(key, version, zip);
        updater.Stage(signed, updater.Check(signed), Convert.ToBase64String(zip));
    }
}

static ReleaseEnvelope Sign(ECDsa key, Version version, byte[] bytes)
{
    var payload = JsonSerializer.SerializeToUtf8Bytes(new
    {
        version = version.ToString(3),
        sha256 = Convert.ToHexStringLower(SHA256.HashData(bytes)),
        size = bytes.Length
    });
    return new ReleaseEnvelope(Convert.ToBase64String(payload), Convert.ToBase64String(
        key.SignData(payload, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation)));
}

static byte[] Package(string output, string? extra = null, bool omitNativeLoader = false)
{
    using var bytes = new MemoryStream();
    using (var zip = new ZipArchive(bytes, ZipArchiveMode.Create, leaveOpen: true))
    {
        foreach (var name in new[] { "SharedCalendar.Desktop.exe", "SharedCalendar.Desktop.dll",
            "SharedCalendar.Desktop.deps.json", "SharedCalendar.Desktop.runtimeconfig.json" })
            zip.CreateEntryFromFile(Path.Combine(output, name), name);
        foreach (var name in new[] { "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll",
            "runtimes/win-x64/native/WebView2Loader.dll", "runtimes/win-x86/native/WebView2Loader.dll",
            "runtimes/win-arm64/native/WebView2Loader.dll", extra })
        {
            if (name is null || (omitNativeLoader && name.StartsWith("runtimes/win-arm64"))) continue;
            using var entry = zip.CreateEntry(name).Open();
            entry.WriteByte(1);
        }
    }
    return bytes.ToArray();
}

static Process StartLauncher() => Process.Start(new ProcessStartInfo(Environment.ProcessPath!)
{
    UseShellExecute = false, CreateNoWindow = true
})!;

static int WaitForRun(string status, Version version, int count)
{
    var prefix = $"{status} {version} ";
    var log = Path.Combine(FixtureRoot(), "runs.log");
    var watch = Stopwatch.StartNew();
    while (watch.Elapsed < TimeSpan.FromSeconds(20))
    {
        if (File.Exists(log))
        {
            using var reader = new StreamReader(new FileStream(log, FileMode.Open, FileAccess.Read, FileShare.ReadWrite));
            var matches = reader.ReadToEnd().Split(Environment.NewLine).Where(line => line.StartsWith(prefix)).ToArray();
            if (matches.Length >= count)
            {
                var pid = int.Parse(matches[count - 1][prefix.Length..]);
                Console.WriteLine($"PASS launch {status} {version} attempt {count}");
                return pid;
            }
        }
        Thread.Sleep(40);
    }
    throw new TimeoutException($"Missing {prefix}attempt {count}. Observed: {File.ReadAllText(log)}");
}

static void Close(int pid)
{
    using var exit = EventWaitHandle.OpenExisting(ExitName(pid));
    exit.Set();
}

static void WaitForExit(Process process)
{
    Check(process.WaitForExit(15000) && process.ExitCode == 0, "launcher exits successfully");
}

static void StopIfNeeded(Process process)
{
    if (!process.HasExited)
    {
        process.Kill(entireProcessTree: true);
        process.WaitForExit();
    }
}

static void Reject(Action action, string label)
{
    try { action(); }
    catch (Exception error) when (DesktopUpdater.IsUpdateError(error))
    {
        Console.WriteLine("PASS rejected " + label);
        return;
    }
    throw new InvalidOperationException("Accepted " + label);
}

static void Check(bool result, string label)
{
    if (!result) throw new InvalidOperationException(label);
    Console.WriteLine("PASS " + label);
}
