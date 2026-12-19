using System.Security.Cryptography;
using System.Text;

namespace SharedCalendar.Desktop;

internal sealed record CalendarAddress(Uri? Start, string? PreviewFolder, string? Error)
{
    internal static CalendarAddress FromSetting(string? setting, string applicationDirectory)
    {
        if (string.IsNullOrWhiteSpace(setting))
        {
            var folder = Path.Combine(applicationDirectory, "www");
            var preview = new Uri("https://preview.example/preview/index.html");
            return new CalendarAddress(preview, folder, null);
        }

        var input = setting.Trim();
        var pathStart = input.IndexOf('/', Math.Min(input.Length, "https://".Length));
        if (!input.StartsWith("https://", StringComparison.OrdinalIgnoreCase) ||
            (pathStart >= 0 && pathStart != input.Length - 1) || input.IndexOfAny(['\\', '@', '?', '#']) >= 0 ||
            !Uri.TryCreate(input, UriKind.Absolute, out var uri) ||
            uri.Scheme != Uri.UriSchemeHttps || uri.UserInfo.Length != 0 ||
            uri.HostNameType == UriHostNameType.Unknown || uri.AbsolutePath != "/" ||
            uri.Query.Length != 0 || uri.Fragment.Length != 0)
        {
            return new CalendarAddress(null, null,
                "CALENDAR_ORIGIN에 https://서버주소 또는 https://서버주소:포트를 입력한 뒤 앱을 다시 실행하세요.");
        }

        return new CalendarAddress(uri, null, null);
    }

    internal bool Allows(string address) => Start is not null &&
        Uri.TryCreate(address, UriKind.Absolute, out var uri) && uri.Scheme == Uri.UriSchemeHttps &&
        uri.UserInfo.Length == 0 && uri.Port == Start.Port &&
        string.Equals(uri.IdnHost, Start.IdnHost, StringComparison.OrdinalIgnoreCase);

    internal string GetProfilePath(string profileRoot)
    {
        var origin = $"{Start!.IdnHost.ToLowerInvariant()}:{Start.Port}";
        var productionFolder = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(origin)));
        return Path.Combine(profileRoot, PreviewFolder is null ? productionFolder : "Preview");
    }
}
