#:property TargetFramework=net10.0-windows
#:property PublishAot=false
using System.Diagnostics;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

// Run from the repository root. Only "init" can create a persistent signing key.
var rust = args is ["build" or "test", _, _, "--rust"];
if (rust) args = args[..3];
if (args is not (["init", _] or ["build" or "test", _, _]) ||
    !Regex.IsMatch(args[1], @"\Ahttps://[a-z0-9.-]+(:[0-9]+)?\z") ||
    !Uri.TryCreate(args[1], UriKind.Absolute, out var origin) || origin.Port == 0)
    throw new ArgumentException("init https://host | build https://host 1.2.3 | test https://calendar.invalid 1.2.3");
var keyName = "SharedCalendar.Updates." + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(origin.AbsoluteUri)));
var provider = CngProvider.MicrosoftSoftwareKeyStorageProvider;
if (args[0] == "init")
{
    using var created = CngKey.Create(CngAlgorithm.ECDsaP256, keyName, new CngKeyCreationParameters {
        Provider = provider, ExportPolicy = CngExportPolicies.None, KeyUsage = CngKeyUsages.Signing
    });
    Console.WriteLine("Created a user-scoped update signing key.");
    return;
}
var test = args[0] == "test";
if (test && !origin.Host.EndsWith(".invalid", StringComparison.Ordinal))
    throw new ArgumentException("Test releases require an .invalid origin.");
if (!Version.TryParse(args[2], out var version) || version.ToString(3) != args[2] ||
    version.Revision >= 0 || Math.Max(Math.Max(version.Major, version.Minor), version.Build) > 65534)
    throw new ArgumentException("Use a three-part release version.");
using var key = test ? null : CngKey.Open(keyName, provider);
if (key != null && (key.Algorithm != CngAlgorithm.ECDsaP256 || key.ExportPolicy != CngExportPolicies.None))
    throw new InvalidOperationException("Unexpected signing key policy.");
using ECDsa signer = key == null ? ECDsa.Create(ECCurve.NamedCurves.nistP256) : new ECDsaCng(key);
var pin = Convert.ToBase64String(signer.ExportSubjectPublicKeyInfo());
var dist = Path.GetFullPath("dist");
Directory.CreateDirectory(dist);
if ((File.GetAttributes(dist) & FileAttributes.ReparsePoint) != 0)
    throw new IOException("Refusing a redirected dist directory.");
var output = Path.Combine(dist, test ? $"test-{Guid.NewGuid():N}" : $"windows-{version}");
if (Directory.Exists(output)) throw new IOException("Release already exists. Inspect the existing build.");
var windows = Path.Combine(output, "windows");
Run("dotnet", "publish", "client/desktop/SharedCalendar.Desktop.csproj", "-c", "Release",
    "--artifacts-path", Path.Combine(output,"artifacts"), "-o", windows,
    $"-p:Version={version}", $"-p:DesktopUpdatePublicKey={pin}");
var assembly = Path.Combine(windows, "SharedCalendar.Desktop.dll");
if (AssemblyName.GetAssemblyName(assembly).Version?.ToString(3) != version.ToString() ||
    File.ReadAllBytes(assembly).AsSpan().IndexOf(Encoding.ASCII.GetBytes(pin)) < 0)
    throw new InvalidDataException("Version or trust pin missing from the build.");
var target = Path.GetFullPath(Environment.GetEnvironmentVariable("CARGO_TARGET_DIR")
    ?? Path.Combine(dist, "rust-build"));
Environment.SetEnvironmentVariable("CALENDAR_UPDATE_PUBLIC_KEY", pin);
string[] binaries = rust ? ["--bins"] : ["--bin", "CalendarStart"];
Run("cargo", ["build", "--locked", "--release", "--manifest-path", "client/windows/Cargo.toml",
    "--target-dir", target, ..binaries]);
File.Copy(Path.Combine(target, "release", "CalendarStart.exe"), Path.Combine(windows, "CalendarStart.exe"));
if (rust)
{
    // 0.3 launchers still validate the companion assembly's version and the nine entry names.
    // The new app runs without the managed runtime. Only its public update key reaches cargo.
    var native = Path.Combine(target, "release", "shared-calendar.exe");
    if (FileVersionInfo.GetVersionInfo(native).FileVersion != version.ToString() ||
        File.ReadAllBytes(native).AsSpan().IndexOf(Encoding.ASCII.GetBytes(pin)) < 0)
        throw new InvalidDataException("Rust build version or trust pin mismatch.");
    File.Copy(native, Path.Combine(windows, "SharedCalendar.Desktop.exe"), true);
}
Run("py", "-3.13", "-B", "tools/windows/package.py", "--origin", args[1], "--release", output,
    "--runtime", rust ? "rust" : "dotnet");
var package = File.ReadAllBytes(Path.Combine(output, "update.bin"));
if (package.Length is 0 or > 8388608) throw new InvalidDataException("Invalid package size.");
var payload = JsonSerializer.SerializeToUtf8Bytes(new {
    version = version.ToString(), sha256 = Convert.ToHexStringLower(SHA256.HashData(package)), size = package.Length
});
var format = DSASignatureFormat.IeeeP1363FixedFieldConcatenation;
var signature = signer.SignData(payload, HashAlgorithmName.SHA256, format);
using var verifier = ECDsa.Create();
verifier.ImportSubjectPublicKeyInfo(Convert.FromBase64String(pin), out _);
if (!verifier.VerifyData(payload, signature, HashAlgorithmName.SHA256, format))
    throw new InvalidDataException("Signature verification failed.");
File.WriteAllText(Path.Combine(output, "release.json"), JsonSerializer.Serialize(new {payload, signature}));
if (test) File.WriteAllText(Path.Combine(output, "test-public-key.txt"), pin);
File.Copy(Path.Combine(output, "install", "SharedCalendar-Windows.zip"), Path.Combine(output, "install.bin"));
File.Copy("tools/windows/worker.mjs", Path.Combine(output, "worker.mjs"));
Console.WriteLine($"Verified {version} ({package.Length} bytes). No deployment performed.");

static void Run(string command, params string[] arguments)
{
    var start = new ProcessStartInfo(command) { UseShellExecute = false, CreateNoWindow = true,
        RedirectStandardOutput = true, RedirectStandardError = true };
    foreach (var argument in arguments) start.ArgumentList.Add(argument);
    using var process = Process.Start(start)!;
    var errors = process.StandardError.ReadToEndAsync();
    Console.Write(process.StandardOutput.ReadToEnd());
    Console.Error.Write(errors.GetAwaiter().GetResult());
    process.WaitForExit();
    if (process.ExitCode != 0) throw new InvalidOperationException($"{command} failed ({process.ExitCode}).");
}
