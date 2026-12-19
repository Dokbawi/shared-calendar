using System.Text.Json;
using Microsoft.Web.WebView2.Core;

namespace SharedCalendar.Desktop;

internal sealed partial class CalendarWindow
{
    private bool updateBusy;

    private async Task ConfigureUpdaterAsync(CoreWebView2 core, DesktopUpdater update)
    {
        var start = address.Start!;
        var origin = new UriBuilder("https", start.IdnHost, start.IsDefaultPort ? -1 : start.Port).Uri
            .GetLeftPart(UriPartial.Authority);
        await core.AddScriptToExecuteOnDocumentCreatedAsync(
            $"if (self === top && location.origin === {JsonSerializer.Serialize(origin)}) " +
            $"Object.defineProperty(window, 'calendarDesktopVersion', {{value: {JsonSerializer.Serialize(update.Version.ToString(3))}}});");
        core.WebMessageReceived += (_, e) => ReceiveUpdateAsync(core, e, update);
    }

    private async void ReceiveUpdateAsync(CoreWebView2 core, CoreWebView2WebMessageReceivedEventArgs message,
        DesktopUpdater update)
    {
        string? id = null;
        string? version = null;
        var blocked = false;
        var ok = false;
        var apply = false;
        try
        {
            if (closing || !address.Allows(message.Source) || !address.Allows(core.Source)) return;
            var json = message.WebMessageAsJson;
            if (json.Length > DesktopRelease.MaxPackageText + 4096) return;
            using var document = JsonDocument.Parse(json);
            var request = document.RootElement;
            if (request.ValueKind != JsonValueKind.Object ||
                !request.TryGetProperty("type", out var type) || type.ValueKind != JsonValueKind.String ||
                type.GetString() != "calendar-desktop" ||
                !request.TryGetProperty("id", out var requestId) || requestId.ValueKind != JsonValueKind.String)
                return;
            id = requestId.GetString();
            if (id is not { Length: > 0 and <= 128 }) return;
            var action = request.GetProperty("action").GetString();
            var signed = request.GetProperty("release");
            var envelope = new ReleaseEnvelope(signed.GetProperty("payload").GetString()!,
                signed.GetProperty("signature").GetString()!);
            var release = update.Check(envelope);
            if (action == "check")
            {
                if (release.Version > update.Version)
                {
                    version = release.Version.ToString(3);
                    blocked = update.IsBlocked(release);
                }
                ok = true;
            }
            else if (!updateBusy)
            {
                updateBusy = true;
                try
                {
                    if (action == "stage")
                    {
                        var package = request.GetProperty("package").GetString()!;
                        await Task.Run(() => update.Stage(envelope, release, package));
                    }
                    else if (action == "apply")
                    {
                        update.Queue(release);
                        apply = true;
                    }
                    else throw new InvalidDataException("Unknown desktop update action.");
                    version = release.Version.ToString(3);
                    blocked = update.IsBlocked(release);
                    ok = true;
                }
                finally
                {
                    if (!apply) updateBusy = false;
                }
            }
        }
        catch (Exception error) when (DesktopUpdater.IsUpdateError(error) ||
            error is System.Runtime.InteropServices.COMException)
        {
            DesktopUpdater.Log(error);
        }

        try
        {
            if (!closing && id is not null && address.Allows(core.Source))
                core.PostWebMessageAsJson(JsonSerializer.Serialize(new { type = "calendar-desktop", id, ok, version, blocked }));
        }
        catch (Exception error) when (error is InvalidOperationException or System.Runtime.InteropServices.COMException)
        {
            DesktopUpdater.Log(error);
        }
        if (apply && !closing) BeginInvoke(Close);
    }
}
