using System.Security.Principal;

namespace SharedCalendar.Desktop;

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        using var identity = WindowsIdentity.GetCurrent();
        var instanceName = $@"Local\SharedCalendar.Desktop.{identity.User!.Value}";
        var data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "SharedCalendar", "Desktop");
        var address = CalendarAddress.FromSetting(Environment.GetEnvironmentVariable("CALENDAR_ORIGIN"), AppContext.BaseDirectory);
        var updater = DesktopUpdater.Create(address, data);
        if (args is [DesktopUpdater.WindowArgument, var token] && Guid.TryParseExact(token, "N", out _))
        {
            if (updater is null) return;
            try
            {
                using var ready = EventWaitHandle.OpenExisting(updater.ReadyName(instanceName, token));
                RunWindow(instanceName, data, address, updater, () => ready.Set());
            }
            catch (WaitHandleCannotBeOpenedException) { }
            return;
        }

        if (updater is not null)
        {
            using var launcher = new DesktopInstance(instanceName + ".Launcher", instanceName);
            if (!launcher.IsPrimary)
            {
                launcher.RequestShow();
                return;
            }
            using (var existing = new DesktopInstance(instanceName))
            {
                if (!existing.IsPrimary)
                {
                    existing.RequestShow();
                    return;
                }
            }
            try
            {
                updater.RunLauncher(Path.Combine(AppContext.BaseDirectory, DesktopRelease.Executable),
                    instanceName, TimeSpan.FromSeconds(60));
                return;
            }
            catch (Exception error) when (DesktopUpdater.IsUpdateError(error))
            {
                DesktopUpdater.Log(error);
            }
        }
        RunWindow(instanceName, data, address, null, null);
    }

    private static void RunWindow(string instanceName, string data, CalendarAddress address,
        DesktopUpdater? updater, Action? ready)
    {
        using var instance = new DesktopInstance(instanceName);
        if (!instance.IsPrimary)
        {
            instance.RequestShow();
            return;
        }
        ApplicationConfiguration.Initialize();
        using var window = new CalendarWindow(new WindowSettings(Path.Combine(data, "window.json")),
            address, Path.Combine(data, "WebView2"), updater: updater, updateReady: ready);
        _ = window.Handle;
        instance.OnShow(() =>
        {
            try { window.BeginInvoke(window.ShowFromTray); }
            catch (InvalidOperationException) when (window.IsDisposed || !window.IsHandleCreated) { }
        });
        Application.Run(window);
    }
}
