using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Text.Json;

namespace SharedCalendar.Desktop;

internal sealed record ReleaseEnvelope(string Payload, string Signature);

internal sealed record DesktopRelease(Version Version, string Sha256, int Size)
{
    internal const int MaxPackageSize = 8 * 1024 * 1024;
    internal const int MaxPackageText = ((MaxPackageSize + 2) / 3) * 4;
    private const int MaxExpandedSize = 64 * 1024 * 1024;
    internal const string Executable = "SharedCalendar.Desktop.exe";
    private const string Assembly = "SharedCalendar.Desktop.dll";

    private static readonly string[] RuntimePaths =
    [
        Executable, Assembly,
        "SharedCalendar.Desktop.deps.json", "SharedCalendar.Desktop.runtimeconfig.json",
        "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll",
        "runtimes/win-x64/native/WebView2Loader.dll",
        "runtimes/win-x86/native/WebView2Loader.dll",
        "runtimes/win-arm64/native/WebView2Loader.dll"
    ];

    internal static Version ParseVersion(string? text)
    {
        if (text is null || text.Length > 17 || !Version.TryParse(text, out var version) ||
            version.Build < 0 || version.Revision != -1 || version.ToString(3) != text ||
            version.Major >= ushort.MaxValue || version.Minor >= ushort.MaxValue ||
            version.Build >= ushort.MaxValue)
            throw new InvalidDataException("Invalid desktop release version.");
        return version;
    }

    internal static ECDsa OpenKey(byte[] key)
    {
        var ecdsa = ECDsa.Create();
        try
        {
            ecdsa.ImportSubjectPublicKeyInfo(key, out var bytesRead);
            if (bytesRead != key.Length || ecdsa.ExportParameters(false).Curve.Oid.Value != "1.2.840.10045.3.1.7")
                throw new CryptographicException("Invalid desktop release public key.");
            return ecdsa;
        }
        catch
        {
            ecdsa.Dispose();
            throw;
        }
    }

    internal static DesktopRelease Verify(ReleaseEnvelope envelope, byte[] key)
    {
        if (envelope.Payload is not { Length: > 0 and <= 1024 } ||
            envelope.Signature is not { Length: 88 })
            throw new InvalidDataException("Invalid desktop release envelope.");
        var payload = Convert.FromBase64String(envelope.Payload);
        var signature = Convert.FromBase64String(envelope.Signature);
        using var ecdsa = OpenKey(key);
        if (signature.Length != 64 ||
            !ecdsa.VerifyData(payload, signature, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation))
            throw new InvalidDataException("Invalid desktop release signature.");

        using var json = JsonDocument.Parse(payload);
        var root = json.RootElement;
        if (root.ValueKind != JsonValueKind.Object || root.EnumerateObject().Count() != 3)
            throw new InvalidDataException("Invalid desktop release payload.");
        var version = ParseVersion(root.GetProperty("version").GetString());
        var sha256 = root.GetProperty("sha256").GetString();
        var size = root.GetProperty("size").GetInt32();
        if (sha256 is not { Length: 64 } || sha256.Any(c => c is not (>= '0' and <= '9' or >= 'a' and <= 'f')) ||
            size is <= 0 or > MaxPackageSize)
            throw new InvalidDataException("Invalid desktop release package metadata.");
        return new DesktopRelease(version, sha256, size);
    }

    internal byte[] VerifyPackage(string package)
    {
        if (package is not { Length: > 0 and <= MaxPackageText })
            throw new InvalidDataException("Invalid desktop release package length.");
        var bytes = Convert.FromBase64String(package);
        if (bytes.Length != Size || !CryptographicOperations.FixedTimeEquals(
            SHA256.HashData(bytes), Convert.FromHexString(Sha256)))
            throw new InvalidDataException("Desktop release package hash mismatch.");
        return bytes;
    }

    internal void Extract(byte[] bytes, string target)
    {
        using var archive = new ZipArchive(new MemoryStream(bytes, writable: false), ZipArchiveMode.Read);
        var remaining = new HashSet<string>(RuntimePaths, StringComparer.Ordinal);
        long expandedSize = 0;
        foreach (var entry in archive.Entries)
        {
            if (!remaining.Remove(entry.FullName) || entry.Length is <= 0 or > MaxExpandedSize ||
                (entry.ExternalAttributes & (int)(FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0 ||
                (entry.ExternalAttributes >>> 28) is not (0 or 8))
                throw new InvalidDataException("Unexpected desktop release ZIP entry.");
            expandedSize += entry.Length;
            if (expandedSize > MaxExpandedSize)
                throw new InvalidDataException("Desktop release expands beyond the limit.");
        }
        if (remaining.Count != 0)
            throw new InvalidDataException("Desktop release ZIP is missing runtime files.");

        var buffer = new byte[64 * 1024];
        foreach (var entry in archive.Entries)
        {
            var path = Path.Combine(target, entry.FullName);
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            using var input = entry.Open();
            using var output = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            for (long left = entry.Length; left > 0;)
            {
                var count = input.Read(buffer, 0, (int)Math.Min(left, buffer.Length));
                if (count == 0) throw new InvalidDataException("Truncated desktop release ZIP entry.");
                output.Write(buffer, 0, count);
                left -= count;
            }
            if (input.ReadByte() != -1)
                throw new InvalidDataException("Desktop release ZIP entry exceeds its declared length.");
        }

        var version = AssemblyName.GetAssemblyName(Path.Combine(target, Assembly)).Version!;
        if (version.Revision != 0 || version.ToString(3) != Version.ToString(3))
            throw new InvalidDataException("Desktop release assembly version mismatch.");
    }
}
