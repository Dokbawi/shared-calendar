using System.Diagnostics;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace SharedCalendar.Desktop;

internal sealed partial class CalendarWindow
{
    private WebView2? browser;
    private Label? status;
    private Button? retry;
    private bool loading;

    private async Task LoadCalendarAsync()
    {
        if (loading || closing) return;
        if (address.Error is not null)
        {
            ShowStatus(address.Error);
            return;
        }

        if (address.PreviewFolder is { } directory && !File.Exists(Path.Combine(directory, "preview", "index.html")))
        {
            ShowStatus("미리보기 파일을 찾을 수 없습니다. 앱을 다시 빌드하거나 CALENDAR_ORIGIN을 설정한 뒤 다시 실행하세요.", true);
            return;
        }

        loading = true;
        ShowStatus("달력 불러오는 중…");
        browser?.Dispose();
        var view = new WebView2
        {
            Name = "calendarBrowser", AccessibleName = "월간 달력", Dock = DockStyle.Fill, Visible = Visible
        };
        browser = view;
        content.Controls.Add(view);
        view.SendToBack();
        try
        {
            var environment = await CoreWebView2Environment.CreateAsync(userDataFolder: address.GetProfilePath(profileRoot));
            if (closing) return;
            await view.EnsureCoreWebView2Async(environment);
            if (closing) return;
            await ConfigureBrowserAsync(view.CoreWebView2, environment);
            if (closing) return;
            view.CoreWebView2.Navigate(address.Start!.AbsoluteUri);
        }
        catch (WebView2RuntimeNotFoundException error)
        {
            Debug.WriteLine(error.GetType().Name);
            if (!closing) ShowStatus("Microsoft Edge WebView2 Runtime을 설치한 뒤 다시 시도하세요.", true);
        }
        catch (Exception error) when (error is InvalidOperationException or IOException or UnauthorizedAccessException
            or System.Runtime.InteropServices.COMException or ArgumentException)
        {
            Debug.WriteLine($"WebView2 initialization: {error.GetType().Name} (0x{error.HResult:X8})");
            if (!closing) ShowStatus("달력을 열 수 없습니다. WebView2 Runtime과 로컬 앱 데이터 폴더를 확인한 뒤 다시 시도하세요.", true);
        }
        finally
        {
            loading = false;
        }
    }

    private async Task ConfigureBrowserAsync(CoreWebView2 core, CoreWebView2Environment environment)
    {
        if (address.PreviewFolder is { } directory)
            core.SetVirtualHostNameToFolderMapping(address.Start!.Host, directory, CoreWebView2HostResourceAccessKind.Deny);

        core.Settings.AreHostObjectsAllowed = false;
        core.Settings.IsWebMessageEnabled = updater is not null;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.AreBrowserAcceleratorKeysEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.NavigationStarting += (_, e) => e.Cancel = !address.Allows(e.Uri);
        core.FrameNavigationStarting += (_, e) => e.Cancel = !address.Allows(e.Uri);
        core.NewWindowRequested += (_, e) => e.Handled = true;
        core.LaunchingExternalUriScheme += (_, e) => e.Cancel = true;
        core.ServerCertificateErrorDetected += (_, e) => e.Action = CoreWebView2ServerCertificateErrorAction.Cancel;
        core.DownloadStarting += (_, e) => { e.Handled = true; e.Cancel = true; };
        core.PermissionRequested += (_, e) =>
        {
            if (address.PreviewFolder is null && e.PermissionKind == CoreWebView2PermissionKind.Notifications &&
                address.Allows(e.Uri)) return;
            e.State = CoreWebView2PermissionState.Deny;
            e.SavesInProfile = false;
        };
        core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All,
            CoreWebView2WebResourceRequestSourceKinds.All);
        core.WebResourceRequested += (_, e) =>
        {
            if (!address.Allows(e.Request.Uri))
                e.Response = environment.CreateWebResourceResponse(null, 403, "Forbidden", "");
        };
        core.NavigationCompleted += (_, e) =>
        {
            if (closing) return;
            if (e.IsSuccess)
            {
                HideStatus();
                if (e.HttpStatusCode is >= 200 and < 400 && address.Allows(core.Source))
                {
                    updateReady?.Invoke();
                    updateReady = null;
                }
            }
            else if (e.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled)
                ShowStatus("달력에 연결할 수 없습니다. 서버 주소·연결·HTTPS 인증서를 확인한 뒤 다시 시도하세요.", true);
            UpdateBrowserUsage();
        };
        core.ProcessFailed += (_, e) =>
        {
            if (!closing && e.ProcessFailedKind is CoreWebView2ProcessFailedKind.BrowserProcessExited or
                CoreWebView2ProcessFailedKind.RenderProcessExited or CoreWebView2ProcessFailedKind.RenderProcessUnresponsive)
                ShowStatus("달력 화면을 표시할 수 없습니다. 다시 시도하세요.", true);
        };
        if (updater is not null) await ConfigureUpdaterAsync(core, updater);
    }

    private void UpdateBrowserUsage()
    {
        if (closing || browser?.CoreWebView2 is not { } core) return;
        try
        {
            var target = Visible && interactive && !clickThrough
                ? CoreWebView2MemoryUsageTargetLevel.Normal
                : CoreWebView2MemoryUsageTargetLevel.Low;
            if (core.MemoryUsageTargetLevel != target) core.MemoryUsageTargetLevel = target;
        }
        catch (Exception error) when (error is InvalidOperationException or System.Runtime.InteropServices.COMException)
        {
            Debug.WriteLine($"WebView2 visibility: {error.GetType().Name} (0x{error.HResult:X8})");
        }
    }

    private void ShowStatus(string message, bool canRetry = false)
    {
        if (status is null)
        {
            status = new Label
            {
                Name = "browserStatus", AccessibleRole = AccessibleRole.StaticText, Dock = DockStyle.Fill,
                TextAlign = ContentAlignment.MiddleCenter, BackColor = SystemColors.Window,
                ForeColor = SystemColors.WindowText, Padding = new Padding(20)
            };
            retry = new Button { Text = "다시 시도", Height = 34, Dock = DockStyle.Bottom };
            retry.Click += (_, _) => _ = LoadCalendarAsync();
            content.Controls.Add(status);
            content.Controls.Add(retry);
        }
        status.Text = message;
        status.Visible = true;
        retry!.Visible = canRetry;
        retry.BringToFront();
        status.BringToFront();
    }

    private void HideStatus()
    {
        status!.Visible = false;
        retry!.Visible = false;
    }
}
