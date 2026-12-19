namespace SharedCalendar.Desktop;

internal sealed partial class CalendarWindow : Form
{
    private static readonly Color Ink = Color.FromArgb(31, 58, 51);
    private static readonly Color Chrome = Color.FromArgb(238, 246, 242);
    private readonly WindowSettings settings;
    private readonly CalendarAddress address;
    private readonly string profileRoot;
    private readonly DesktopUpdater? updater;
    private Action? updateReady;
    private readonly Panel content = new() { Dock = DockStyle.Fill };
    private readonly Icon calendarIcon = new(typeof(CalendarWindow), "calendar.ico");
    private readonly TrackBar opacity = new()
    {
        Name = "opacitySlider", AccessibleName = "창 불투명도", Minimum = WindowSettings.MinOpacity, Maximum = 100,
        SmallChange = 1, LargeChange = 5, TickStyle = TickStyle.None, AutoSize = false, Margin = new Padding(2, 0, 0, 0)
    };
    private readonly Label opacityValue = new()
    {
        Name = "opacityValue", AutoSize = true, Anchor = AnchorStyles.Right, Margin = Padding.Empty
    };
    private readonly Button lockButton = new() { Name = "lockButton" };
    private readonly System.Windows.Forms.Timer saveTimer = new() { Interval = 450 };
    private readonly ToolTip hints = new();
    private readonly NotifyIcon tray;
    private readonly ToolStripMenuItem trayLock;
    private readonly ToolStripMenuItem trayVisibility;
    private WindowLayout savedLayout;
    private bool clickThrough;
    private bool interactive;
    private bool closing;

    internal CalendarWindow(WindowSettings settings, CalendarAddress address, string profileRoot, bool enableTray = true,
        DesktopUpdater? updater = null, Action? updateReady = null)
    {
        this.settings = settings;
        this.address = address;
        this.profileRoot = profileRoot;
        this.updater = updater;
        this.updateReady = updateReady;

        Text = "둘이 쓰는 달력";
        Icon = calendarIcon;
        Font = SystemFonts.MessageBoxFont!;
        ForeColor = Ink;
        BackColor = Chrome;
        AutoScaleMode = AutoScaleMode.Dpi;
        AutoScaleDimensions = new SizeF(96, 96);
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.Manual;
        ShowInTaskbar = false;
        MaximizeBox = false;
        MinimizeBox = false;
        MinimumSize = new Size(438, 360);
        Padding = new Padding(6, 3, 6, 9);

        var header = new TableLayoutPanel
        {
            Dock = DockStyle.Top, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink,
            ColumnCount = 5, RowCount = 1, BackColor = Chrome
        };
        header.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        for (var column = 1; column < header.ColumnCount; column++)
            header.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        header.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        var grip = new Label
        {
            Name = "windowGrip", Text = "창 이동", Dock = DockStyle.Fill, AutoSize = true,
            Padding = new Padding(7, 0, 0, 0), TextAlign = ContentAlignment.MiddleLeft,
            Cursor = Cursors.SizeAll
        };
        grip.MouseDown += DragWindow;
        header.MouseDown += DragWindow;
        opacity.Size = new Size(74, 28);
        opacity.Anchor = AnchorStyles.None;
        var hideButton = new Button { Name = "hideButton", Text = "숨기기", AccessibleName = "알림 영역으로 숨기기" };
        lockButton.Text = "클릭 통과";
        lockButton.AccessibleDescription = "알림 영역의 달력 아이콘을 두 번 클릭하면 편집할 수 있습니다.";
        StyleButton(lockButton);
        StyleButton(hideButton);
        hints.SetToolTip(grip, "끌어서 위치 이동 · 위치는 자동 저장");
        hints.SetToolTip(opacity, "창 불투명도 조절");
        hints.SetToolTip(lockButton, "바탕화면 아이콘 사용 · 알림 영역의 달력 아이콘을 두 번 클릭해 편집 복귀");
        hints.SetToolTip(hideButton, "알림 영역으로 숨기기");
        header.Controls.Add(grip, 0, 0);
        header.Controls.Add(opacityValue, 1, 0);
        header.Controls.Add(opacity, 2, 0);
        header.Controls.Add(lockButton, 3, 0);
        header.Controls.Add(hideButton, 4, 0);
        Controls.Add(content);
        Controls.Add(header);

        var primaryArea = Screen.PrimaryScreen!.WorkingArea;
        savedLayout = settings.Restore(primaryArea, WorkingAreas(), MinimumSize, new Size(960, 690));
        Bounds = savedLayout.Bounds;
        opacity.Value = savedLayout.Opacity;
        UpdateOpacityLabel();
        opacity.ValueChanged += (_, _) =>
        {
            UpdateOpacityLabel();
            ApplyWindowStyle();
            saveTimer.Stop();
            saveTimer.Start();
        };
        saveTimer.Tick += (_, _) => SaveWindow();
        lockButton.Click += (_, _) => SetClickThrough(true);
        hideButton.Click += (_, _) => HideToTray();

        var menu = new ContextMenuStrip();
        menu.Items.Add("달력 편집", null, (_, _) => ShowFromTray());
        trayLock = new ToolStripMenuItem("클릭 통과", null, (_, _) => SetClickThrough(!clickThrough));
        trayVisibility = new ToolStripMenuItem("달력 숨기기", null, (_, _) =>
        {
            if (Visible) HideToTray();
            else ShowFromTray();
        });
        menu.Items.AddRange([trayLock, trayVisibility, new ToolStripSeparator(),
            new ToolStripMenuItem("종료", null, (_, _) => Close())]);
        tray = new NotifyIcon { Text = Text, Icon = Icon, ContextMenuStrip = menu, Visible = enableTray };
        tray.DoubleClick += (_, _) => ShowFromTray();
        ShowStatus("달력 불러오는 중…");
    }

    internal ContextMenuStrip TrayMenu => tray.ContextMenuStrip!;

    protected override bool ShowWithoutActivation => true;

    protected override CreateParams CreateParams
    {
        get
        {
            var parameters = base.CreateParams;
            parameters.Style |= NativeWindow.ThickFrame;
            parameters.ExStyle |= NativeWindow.ToolWindow | NativeWindow.Layered;
            return parameters;
        }
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        ApplyWindowStyle();
    }

    protected override void OnShown(EventArgs e)
    {
        base.OnShown(e);
        NativeWindow.SendToBottom(Handle);
        _ = LoadCalendarAsync();
    }

    protected override void OnDeactivate(EventArgs e)
    {
        base.OnDeactivate(e);
        interactive = false;
        if (IsHandleCreated && Visible) NativeWindow.SendToBottom(Handle);
        UpdateBrowserUsage();
    }

    protected override void OnActivated(EventArgs e)
    {
        base.OnActivated(e);
        interactive = true;
        UpdateBrowserUsage();
    }

    protected override void OnVisibleChanged(EventArgs e)
    {
        base.OnVisibleChanged(e);
        if (Visible && IsHandleCreated) NativeWindow.SendToBottom(Handle);
        if (trayVisibility is not null) trayVisibility.Text = Visible ? "달력 숨기기" : "달력 표시";
        if (browser is not null) browser.Visible = Visible;
        UpdateBrowserUsage();
    }

    protected override void OnResizeEnd(EventArgs e)
    {
        base.OnResizeEnd(e);
        RecoverBounds();
        SaveWindow();
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        base.OnFormClosing(e);
        if (e.Cancel) return;
        closing = true;
        SaveWindow();
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        using var pen = new Pen(SystemInformation.HighContrast ? SystemColors.WindowText : Color.FromArgb(108, 135, 125));
        var x = ClientSize.Width - 2;
        var y = ClientSize.Height - 2;
        for (var length = 3; length <= 9; length += 3)
            e.Graphics.DrawLine(pen, x - length, y, x, y - length);
    }

    protected override void WndProc(ref Message message)
    {
        base.WndProc(ref message);
        if (message.Msg == NativeWindow.NcHitTest)
        {
            if (clickThrough) message.Result = NativeWindow.HitTransparent;
            else if (message.Result == NativeWindow.Client)
                message.Result = ResizeHitTest(PointToClient(NativeWindow.UnpackPoint(message.LParam)));
        }
        else if (message.Msg == NativeWindow.DisplayChange ||
                 (message.Msg == NativeWindow.SettingChange && message.WParam == NativeWindow.SetWorkArea))
        {
            if (IsHandleCreated && !closing) BeginInvoke(RecoverBounds);
        }
    }

    internal void ShowFromTray()
    {
        if (closing || IsDisposed) return;
        RecoverBounds();
        SetClickThrough(false);
        Show();
        BringToFront();
        Activate();
    }

    internal void HideToTray()
    {
        SaveWindow();
        Hide();
    }

    internal void SetClickThrough(bool enabled)
    {
        if (enabled) SaveWindow();
        clickThrough = enabled;
        ApplyWindowStyle();
        if (enabled) NativeWindow.SendToBottom(Handle);
        lockButton.Text = enabled ? "트레이에서 해제" : "클릭 통과";
        trayLock.Checked = enabled;
        tray.Text = enabled ? "둘이 쓰는 달력 · 클릭 통과 중" : Text;
        UpdateBrowserUsage();
    }

    private static void StyleButton(Button button)
    {
        button.AutoSize = true;
        button.MinimumSize = new Size(64, 27);
        button.Margin = new Padding(3, 1, 0, 1);
        button.Anchor = AnchorStyles.None;
        button.FlatStyle = FlatStyle.Flat;
        button.FlatAppearance.BorderColor = Color.FromArgb(174, 196, 187);
        button.BackColor = SystemInformation.HighContrast ? SystemColors.ButtonFace : Color.White;
        button.ForeColor = SystemInformation.HighContrast ? SystemColors.ControlText : Ink;
    }

    private void DragWindow(object? sender, MouseEventArgs e)
    {
        if (e.Button != MouseButtons.Left || clickThrough) return;
        NativeWindow.ReleaseCapture();
        var point = ((Control)sender!).PointToScreen(e.Location);
        NativeWindow.SendMessage(Handle, NativeWindow.NcLeftButtonDown, NativeWindow.Caption, NativeWindow.PackPoint(point));
    }

    private int ResizeHitTest(Point point)
    {
        var left = point.X < Padding.Left;
        var right = point.X >= ClientSize.Width - Padding.Right;
        var top = point.Y < Padding.Top;
        var bottom = point.Y >= ClientSize.Height - Padding.Bottom;
        if (top) return left ? NativeWindow.TopLeft : right ? NativeWindow.TopRight : NativeWindow.Top;
        if (bottom) return left ? NativeWindow.BottomLeft : right ? NativeWindow.BottomRight : NativeWindow.Bottom;
        return left ? NativeWindow.Left : right ? NativeWindow.Right : NativeWindow.Client;
    }

    private void ApplyWindowStyle()
    {
        if (!IsHandleCreated) return;
        var style = NativeWindow.GetWindowLong(Handle, NativeWindow.ExtendedStyle);
        var lockStyles = NativeWindow.Transparent | NativeWindow.NoActivate;
        var next = (style | NativeWindow.Layered) & ~lockStyles;
        if (clickThrough) next |= lockStyles;
        if (style != next) NativeWindow.SetWindowLong(Handle, NativeWindow.ExtendedStyle, next);
        NativeWindow.SetLayeredWindowAttributes(Handle, 0, (byte)Math.Round(opacity.Value * 255 / 100.0), NativeWindow.Alpha);
    }

    private void UpdateOpacityLabel() => opacityValue.Text = $"불투명도 {opacity.Value}%";

    private static Rectangle[] WorkingAreas() => Screen.AllScreens.Select(screen => screen.WorkingArea).ToArray();

    private void RecoverBounds()
    {
        var recovered = WindowSettings.Constrain(Bounds, Screen.PrimaryScreen!.WorkingArea, WorkingAreas(), MinimumSize);
        if (Bounds != recovered) Bounds = recovered;
    }

    private void SaveWindow()
    {
        saveTimer.Stop();
        if (WindowState != FormWindowState.Normal) return;
        var current = new WindowLayout(Left, Top, Width, Height, opacity.Value);
        if (savedLayout != current && settings.Save(current)) savedLayout = current;
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            closing = true;
            saveTimer.Dispose();
            hints.Dispose();
            tray.Visible = false;
            tray.ContextMenuStrip?.Dispose();
            tray.Dispose();
        }
        base.Dispose(disposing);
        if (disposing) calendarIcon.Dispose();
    }
}
