using System.Diagnostics;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using SharedCalendar.Desktop;
using NativeWindow = SharedCalendar.Desktop.NativeWindow;

namespace SharedCalendar.Desktop.Tests;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args is ["signal", var name])
        {
            using var secondary = new DesktopInstance(name);
            if (secondary.IsPrimary) return 2;
            secondary.RequestShow();
            return 0;
        }

        Console.OutputEncoding = System.Text.Encoding.UTF8;
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        if (args is ["restore", var settingsPath, var previewDirectory, var profileRoot, var expectedJson])
        {
            var expected = JsonSerializer.Deserialize<WindowLayout>(expectedJson)!;
            using var restored = new CalendarWindow(new WindowSettings(settingsPath),
                CalendarAddress.FromSetting(null, previewDirectory), profileRoot, enableTray: false);
            return restored.Bounds == expected.Bounds &&
                ((TrackBar)restored.Controls.Find("opacitySlider", true).Single()).Value == expected.Opacity &&
                GetAlpha(restored.Handle) == (byte)Math.Round(expected.Opacity * 255 / 100.0) ? 0 : 3;
        }
        var scratch = Path.Combine(Path.GetTempPath(), "shared-calendar-desktop-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(scratch);
        using var context = new ApplicationContext();
        var result = 1;
        async void Start(object? sender, EventArgs e)
        {
            Application.Idle -= Start;
            try
            {
                await RunAsync(scratch, args.Length > 0 ? args[0] : AppContext.BaseDirectory);
                result = 0;
            }
            catch (Exception error)
            {
                Console.Error.WriteLine(error);
            }
            finally
            {
                context.ExitThread();
            }
        }
        Application.Idle += Start;
        Application.Run(context);
        Console.WriteLine($"Evidence and isolated WebView2 profile: {scratch}");
        return result;
    }

    private static async Task RunAsync(string scratch, string appDirectory)
    {
        var address = CalendarAddress.FromSetting(null, appDirectory);
        var expectedOrigin = CalendarAddress.FromSetting("https://calendar.example:8443", appDirectory);
        Check(expectedOrigin.Allows("https://calendar.example:8443/path?q=1") &&
            !expectedOrigin.Allows("https://calendar.example/path") &&
            !expectedOrigin.Allows("http://calendar.example:8443/path") &&
            !expectedOrigin.Allows("https://calendar.example.invalid:8443/path") &&
            !expectedOrigin.Allows("https://someone@calendar.example:8443/path"), "HTTPS host and port allowlist");
        foreach (var invalid in new[] { "http://calendar.example", "https://@calendar.example", "https://calendar.example/other/.." })
            Check(CalendarAddress.FromSetting(invalid, appDirectory).Error is not null, "Reject invalid origin " + invalid);
        await CheckSingleInstanceAsync();

        var path = Path.Combine(scratch, "layout.json");
        var settings = new WindowSettings(path);
        var root = Path.Combine(scratch, "profile");
        var workArea = Screen.PrimaryScreen!.WorkingArea;
        var offscreen = new Point(SystemInformation.VirtualScreen.Right + 180, workArea.Top + 30);
        var initialForeground = GetForegroundWindow();
        using var witness = new WitnessWindow { Bounds = new Rectangle(offscreen, new Size(900, 670)) };
        witness.Show();
        using var window = new CalendarWindow(settings, address, root, enableTray: false);
        Check(workArea.Contains(window.Bounds), "Defaults within work area");
        window.Location = offscreen;
        window.Show();
        var view = await WaitForBrowserAsync(window);
        var core = view.CoreWebView2;
        Check(window.Visible && GetForegroundWindow() == initialForeground, "Nonactivating background launch");
        CheckCalendarIcon(window.Icon, "Form uses the calendar artwork");
        using (var appIcon = Icon.ExtractAssociatedIcon(Path.Combine(appDirectory, "SharedCalendar.Desktop.exe")))
            CheckCalendarIcon(appIcon, "Windows extracts the calendar artwork from the executable");
        Check(IsAbove(witness.Handle, window.Handle), "Calendar is below the ordinary witness window");
        var shell = GetShellWindow();
        if (shell != 0)
            Check(IsAbove(window.Handle, shell), "Calendar is above the Windows shell desktop");
        else
            Console.WriteLine("SKIP Shell desktop Z-order: no shell window on this desktop");
        Check(core.Source == "https://preview.example/preview/index.html", "Real packaged preview navigated on virtual HTTPS host");
        Check((await core.ExecuteScriptAsync("document.querySelectorAll('[data-date]').length")) is not "0", "Month date cells rendered");
        Check(core.MemoryUsageTargetLevel == CoreWebView2MemoryUsageTargetLevel.Low, "Background WebView2 memory target is low");
        var screenshot = Path.Combine(scratch, "preview.png");
        await using (var destination = File.Create(screenshot))
            await core.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, destination);
        using (var image = new Bitmap(screenshot))
        {
            var colors = new HashSet<int>();
            for (var x = 0; x < image.Width; x += 9)
            for (var y = 0; y < image.Height; y += 9)
                colors.Add(image.GetPixel(x, y).ToArgb());
            Check(colors.Count > 12, $"Rendered WebView2 screenshot {image.Width}×{image.Height}, {colors.Count} sampled colors");
        }
        RecordWindowPrint(window, scratch, "window-initial.png");

        var titleBefore = await core.ExecuteScriptAsync("document.querySelector('[data-month-title]')?.textContent || document.body.innerText");
        var next = await core.ExecuteScriptAsync("""
            (() => {
              const button = [...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === '다음 달');
              if (!button) return null;
              const r = button.getBoundingClientRect();
              return {x:r.x+r.width/2,y:r.y+r.height/2};
            })()
            """);
        using (var position = JsonDocument.Parse(next))
        {
            Check(position.RootElement.ValueKind == JsonValueKind.Object, "Find next-month control");
            var x = position.RootElement.GetProperty("x").GetDouble();
            var y = position.RootElement.GetProperty("y").GetDouble();
            await core.CallDevToolsProtocolMethodAsync("Input.dispatchMouseEvent", JsonSerializer.Serialize(new
                { type = "mousePressed", x, y, button = "left", clickCount = 1 }));
            await core.CallDevToolsProtocolMethodAsync("Input.dispatchMouseEvent", JsonSerializer.Serialize(new
                { type = "mouseReleased", x, y, button = "left", clickCount = 1 }));
        }
        await UntilAsync(async () => titleBefore != await core.ExecuteScriptAsync(
            "document.querySelector('[data-month-title]')?.textContent || document.body.innerText"), "Preview month changed by WebView2 input");

        var slider = (TrackBar)window.Controls.Find("opacitySlider", true).Single();
        Check(GetAlpha(window.Handle) == 224, "Default compositor alpha 224/255");
        SendMessage(slider.Handle, 0x0100, 0x25, 0); // WM_KEYDOWN, VK_LEFT
        SendMessage(slider.Handle, 0x0101, 0x25, 0); // WM_KEYUP, VK_LEFT
        Check(slider.Value == 87 && GetAlpha(window.Handle) == 222, "Native slider key input changes compositor alpha");
        RecordWindowPrint(window, scratch, "window.png");

        var corner = window.PointToScreen(new Point(window.ClientSize.Width - 2, window.ClientSize.Height - 2));
        Check(SendMessage(window.Handle, NativeWindow.NcHitTest, 0, NativeWindow.PackPoint(corner)) == NativeWindow.BottomRight,
            "Native lower-right resize hit test");
        var originalWidth = view.Width;
        Check(NativeWindow.SetWindowPos(window.Handle, 0, offscreen.X, offscreen.Y, 735, 540, NativeWindow.NoFocus | 4),
            "Native nonactivating move and resize");
        Check(window.Width == 735 && view.Width != originalWidth, "WebView2 resized with the native window");
        var regularSize = window.Size;
        window.Size = window.MinimumSize;
        var lockButton = (Button)window.Controls.Find("lockButton", true).Single();
        var grip = window.Controls.Find("windowGrip", true).Single();
        var opacityValue = window.Controls.Find("opacityValue", true).Single();
        var hideButton = window.Controls.Find("hideButton", true).Single();
        Check(grip.Text != window.Text && grip.Cursor == Cursors.SizeAll, "Distinct drag handle with move cursor");
        CheckHeaderFits(grip, opacityValue, slider, lockButton, hideButton);
        lockButton.PerformClick();
        var styles = NativeWindow.GetWindowLong(window.Handle, NativeWindow.ExtendedStyle);
        var required = NativeWindow.Layered | NativeWindow.Transparent | NativeWindow.NoActivate;
        Check((styles & required) == required && SendMessage(window.Handle, NativeWindow.NcHitTest, 0,
            NativeWindow.PackPoint(corner)) == NativeWindow.HitTransparent, "Click-through lock creates transparent native hit testing");
        Check(lockButton.Text == "트레이에서 해제", "Locked header shows where to recover input");
        CheckHeaderFits(grip, opacityValue, slider, lockButton, hideButton);
        RecordWindowPrint(window, scratch, "minimum-locked.png");
        var lockedLayout = JsonSerializer.Deserialize<WindowLayout>(File.ReadAllText(path));
        Check(lockedLayout?.Bounds == window.Bounds && lockedLayout.Opacity == slider.Value,
            "Lock saves current window bounds and opacity");
        var trayLock = window.TrayMenu.Items.OfType<ToolStripMenuItem>().Single(item => item.Text == "클릭 통과");
        Check(trayLock.Checked, "Tray shows click-through enabled");
        trayLock.PerformClick();
        Check(!trayLock.Checked && (NativeWindow.GetWindowLong(window.Handle, NativeWindow.ExtendedStyle) &
            (NativeWindow.Transparent | NativeWindow.NoActivate)) == 0 && GetForegroundWindow() == initialForeground,
            "Tray toggle restores pointer input without activating the window");
        window.Size = regularSize;

        var webRequests = 0;
        core.WebResourceRequested += (_, _) => ++webRequests;
        var receiver = core.GetDevToolsProtocolEventReceiver("Network.requestWillBeSent");
        var cdpRequests = 0;
        receiver.DevToolsProtocolEventReceived += (_, _) => ++cdpRequests;
        await core.CallDevToolsProtocolMethodAsync("Network.enable", "{}");
        await Task.Delay(2000);
        var extended = Environment.GetCommandLineArgs().Contains("--extended");
        for (var sample = 0; sample < (extended ? 3 : 1); sample++)
            await MeasureIdleAsync(core, () => (webRequests, cdpRequests), "visible", extended ? 30000 : 20000);
        ((Button)window.Controls.Find("hideButton", true).Single()).PerformClick();
        Check(!window.Visible && !view.Visible && core.MemoryUsageTargetLevel == CoreWebView2MemoryUsageTargetLevel.Low,
            "Hidden native and WebView2 windows with low WebView2 memory target");
        await MeasureIdleAsync(core, () => (webRequests, cdpRequests), "hidden", 5000);
        window.Show();
        Check(window.Visible && view.Visible, "Showing calendar restores WebView2 visibility");
        Check(GetForegroundWindow() == initialForeground, "Foreground unchanged across test inputs, resize, and hide/show");

        var persisted = new Rectangle(workArea.Left + 47, workArea.Top + 31, 735, 540);
        // Keep the on-screen location test hidden. Closing still uses the production settings path.
        window.HideToTray();
        window.Bounds = persisted;
        window.Close();
        var expectedLayout = new WindowLayout(persisted.X, persisted.Y, persisted.Width, persisted.Height, 87);
        using (var restarted = LaunchTestProcess("restore", path, appDirectory, root, JsonSerializer.Serialize(expectedLayout)))
        using (var restartTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(8)))
        {
            await restarted.WaitForExitAsync(restartTimeout.Token);
            Check(restarted.ExitCode == 0, "Separate native process restores saved position, size, slider, and compositor alpha");
        }
        File.WriteAllText(path, "{ invalid");
        Check(settings.Restore(workArea, [workArea], new Size(438, 360), new Size(960, 690)).Opacity == WindowSettings.DefaultOpacity,
            "Corrupt window settings recover defaults");
        Check(workArea.Contains(WindowSettings.Constrain(new Rectangle(9999, 9999, 735, 540), workArea, [workArea], new Size(438, 360))),
            "Disconnected monitor geometry recovers to working area");
    }

    private static async Task CheckSingleInstanceAsync()
    {
        var name = @"Local\SharedCalendar.Desktop.Test." + Guid.NewGuid().ToString("N");
        using var primary = new DesktopInstance(name);
        var signalled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        primary.OnShow(() => signalled.TrySetResult());
        using var secondary = LaunchTestProcess("signal", name);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(8));
        await secondary.WaitForExitAsync(timeout.Token);
        await signalled.Task.WaitAsync(timeout.Token);
        Check(primary.IsPrimary && secondary.ExitCode == 0, "Cross-process single instance routes show request to the primary");
    }

    private static Process LaunchTestProcess(params string[] arguments)
    {
        var start = new ProcessStartInfo(Environment.ProcessPath!) { UseShellExecute = false, CreateNoWindow = true };
        foreach (var argument in arguments) start.ArgumentList.Add(argument);
        return Process.Start(start)!;
    }

    private static async Task<WebView2> WaitForBrowserAsync(CalendarWindow window)
    {
        WebView2? browser = null;
        await UntilAsync(async () =>
        {
            browser = window.Controls.Find("calendarBrowser", true).OfType<WebView2>().SingleOrDefault();
            return browser?.CoreWebView2 is { } core &&
                await core.ExecuteScriptAsync("document.querySelectorAll('[data-date]').length") is not ("0" or "null");
        }, "Preview ready", () => window.Controls.Find("browserStatus", true).SingleOrDefault()?.Text);
        return browser!;
    }

    private static void CheckCalendarIcon(Icon? icon, string label)
    {
        using var bitmap = (icon ?? throw new InvalidOperationException(label)).ToBitmap();
        var teal = bitmap.GetPixel(bitmap.Width / 2, bitmap.Height / 8);
        var orange = bitmap.GetPixel(bitmap.Width * 5 / 8, bitmap.Height * 5 / 8);
        Check(teal.A == 255 && teal.G > teal.B && teal.B > teal.R && orange.A == 255 &&
            orange.R > orange.G && orange.G > orange.B, label);
    }

    private static void CheckHeaderFits(params Control[] controls)
    {
        var header = controls[0].Parent!.DisplayRectangle;
        Check(controls.All(control => header.Contains(control.Bounds) &&
                (control is TrackBar || control.Width >= control.PreferredSize.Width))
            && controls.Zip(controls.Skip(1)).All(pair => pair.First.Right <= pair.Second.Left),
            "Minimum-width toolbar controls fit and do not overlap");
    }

    private static byte GetAlpha(nint handle)
    {
        if (!GetLayeredWindowAttributes(handle, out _, out var alpha, out var flags) || flags != NativeWindow.Alpha)
            throw new InvalidOperationException("GetLayeredWindowAttributes did not return a valid alpha");
        return alpha;
    }

    private static void RecordWindowPrint(CalendarWindow window, string scratch, string fileName)
    {
        using var output = new Bitmap(window.Width, window.Height);
        using var graphics = Graphics.FromImage(output);
        var dc = graphics.GetHdc();
        bool printed;
        try { printed = PrintWindow(window.Handle, dc, 2); } // PW_RENDERFULLCONTENT
        finally { graphics.ReleaseHdc(dc); }
        if (printed) output.Save(Path.Combine(scratch, fileName), ImageFormat.Png);
        Console.WriteLine($"Native window PrintWindow={printed}");
    }

    private static async Task MeasureIdleAsync(CoreWebView2 core, Func<(int WebView, int Cdp)> getRequests,
        string label, int duration)
    {
        var before = ProcessSnapshot(core);
        var requestBefore = getRequests();
        var watch = Stopwatch.StartNew();
        await Task.Delay(duration);
        var after = ProcessSnapshot(core);
        watch.Stop();
        var requestAfter = getRequests();
        var matching = before.Keys.Intersect(after.Keys).ToArray();
        var cpuMs = matching.Sum(id => (after[id].Cpu - before[id].Cpu).TotalMilliseconds);
        var privateMemory = after.Values.Sum(process => process.PrivateBytes) / 1048576d;
        var workingSet = after.Values.Sum(process => process.WorkingSet) / 1048576d;
        var web = requestAfter.WebView - requestBefore.WebView;
        var cdp = requestAfter.Cdp - requestBefore.Cdp;
        Console.WriteLine($"Idle {label} {watch.Elapsed.TotalSeconds:F2}s: app+{after.Count - 1} WebView2 processes, " +
            $"{matching.Length} matched PID samples, {cpuMs:F1} ms CPU ({cpuMs / watch.Elapsed.TotalMilliseconds * 100:F2}% one core), " +
            $"{privateMemory:F1} MiB private bytes, {workingSet:F1} MiB summed working set, {web} WebView requests, {cdp} CDP requests");
        Check(after.Count > 1, "Idle sample included WebView2 children");
        Check(web == 0 && cdp == 0, $"No page requests during {label} idle sample");
    }

    private static Dictionary<int, (TimeSpan Cpu, long PrivateBytes, long WorkingSet)> ProcessSnapshot(CoreWebView2 core)
    {
        var items = new Dictionary<int, (TimeSpan, long, long)>();
        foreach (var id in core.Environment.GetProcessInfos().Select(info => info.ProcessId).Append(Environment.ProcessId).Distinct())
        {
            try
            {
                using var process = Process.GetProcessById(id);
                items[id] = (process.TotalProcessorTime, process.PrivateMemorySize64, process.WorkingSet64);
            }
            catch (Exception error) when (error is ArgumentException or InvalidOperationException) { }
        }
        return items;
    }

    private static bool IsAbove(nint upper, nint lower)
    {
        for (var handle = GetWindow(lower, 3); handle != 0; handle = GetWindow(handle, 3))
            if (handle == upper) return true;
        return false;
    }

    private static async Task UntilAsync(Func<Task<bool>> predicate, string label, Func<string?>? diagnostic = null)
    {
        var clock = Stopwatch.StartNew();
        while (clock.Elapsed < TimeSpan.FromSeconds(25))
        {
            if (await predicate())
            {
                Console.WriteLine("PASS " + label);
                return;
            }
            await Task.Delay(60);
        }
        throw new InvalidOperationException(label + " timed out. " + diagnostic?.Invoke());
    }

    private static void Check(bool condition, string label)
    {
        if (!condition) throw new InvalidOperationException(label);
        Console.WriteLine("PASS " + label);
    }

    private sealed class WitnessWindow : Form
    {
        protected override bool ShowWithoutActivation => true;
        internal WitnessWindow()
        {
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
        }
    }

    [DllImport("user32.dll")]
    private static extern nint GetForegroundWindow();
    [DllImport("user32.dll")]
    private static extern nint GetShellWindow();
    [DllImport("user32.dll")]
    private static extern nint GetWindow(nint window, uint relation);
    [DllImport("user32.dll", EntryPoint = "SendMessageW")]
    private static extern nint SendMessage(nint window, int message, nint wParam, nint lParam);
    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetLayeredWindowAttributes(nint window, out uint key, out byte alpha, out uint flags);
    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool PrintWindow(nint window, nint dc, uint flags);
}
