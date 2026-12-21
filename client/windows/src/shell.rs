mod chrome;
mod layout;
mod widget;

use crate::{browser::Browser, Options};
use chrome::{Chrome, Controls};
pub(crate) use layout::Frame;
use layout::{scale, Bounds, Layout, MIN_OPACITY};
use std::cell::Cell;
use std::io;
use std::path::PathBuf;
use std::ptr::{null, null_mut};
use windows_sys::core::{w, PCWSTR};
use windows_sys::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    InvalidateRect, MonitorFromWindow, RedrawWindow, ScreenToClient, MONITOR_DEFAULTTOPRIMARY,
    RDW_ALLCHILDREN, RDW_INVALIDATE,
};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::System::Threading::GetCurrentThreadId;
use windows_sys::Win32::UI::Controls::{
    InitCommonControlsEx, DRAWITEMSTRUCT, ICC_BAR_CLASSES, ICC_STANDARD_CLASSES,
    INITCOMMONCONTROLSEX,
};
use windows_sys::Win32::UI::HiDpi::{
    GetDpiForWindow, SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    EnableWindow, GetKeyState, IsWindowEnabled, SetFocus, VK_SHIFT, VK_TAB,
};
use windows_sys::Win32::UI::Shell::*;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

const CLASS: PCWSTR = w!("SharedCalendarRustWindow");
const TITLE: PCWSTR = w!("둘이 쓰는 달력");
const TRAY: u32 = WM_APP + 1;
const LIVE_BOUNDS: u32 = WM_APP + 2;
const BROWSER_READY: u32 = WM_APP + 10;
const BROWSER_FAILED: u32 = WM_APP + 11;
const SHOW_FROM_TRAY: u32 = WM_APP + 12;
const FOCUS_CHROME: u32 = WM_APP + 13;
const FINISH_UPDATE: u32 = WM_APP + 14;
const SAVE_TIMER: usize = 1;
const DESKTOP_TIMER: usize = 2;
const TBM_GETPOS: u32 = WM_USER;
const EDIT_MENU: i32 = 201;
const LOCK_MENU: i32 = 202;
const VISIBILITY_MENU: i32 = 203;
const EXIT_MENU: i32 = 204;
const STARTUP_MENU: i32 = 205;
const ADDRESS_MENU: i32 = 206;
const CALENDAR_TASK_MENU: i32 = 207;
const WIDGET_MENU: i32 = 208;
const NIN_KEYSELECT: u32 = NIN_SELECT | 1;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Status {
    Loading,
    Ready,
    InitializationFailed,
    NavigationFailed,
}

#[derive(Clone, Copy)]
enum Focus {
    Browser,
    Tab(bool),
    KeyboardControl(bool),
}

struct Window {
    hwnd: Cell<HWND>,
    path: PathBuf,
    chrome: Chrome,
    saved: Cell<Layout>,
    dpi: Cell<u32>,
    opacity: Cell<i32>,
    click_through: Cell<bool>,
    widget: Cell<bool>,
    widget_host: Cell<HWND>,
    switching_widget: Cell<bool>,
    lost_desktop: Cell<bool>,
    active: Cell<bool>,
    closing: Cell<bool>,
    moving: Cell<bool>,
    tray: Cell<bool>,
    tray_version_4: Cell<bool>,
    icon: HICON,
    taskbar_created: u32,
    status: Cell<Status>,
    browser_dirty: Cell<bool>,
    dispatch_browser: Cell<*const Browser>,
    live_bounds_queued: Cell<bool>,
    retry: Cell<bool>,
    finish_update: Cell<bool>,
    focus: Cell<Option<Focus>>,
}

impl Window {
    fn new(path: PathBuf, saved: Layout, icon: HICON) -> Self {
        Self {
            hwnd: Cell::new(null_mut()),
            path,
            chrome: Chrome::new(),
            saved: Cell::new(saved),
            dpi: Cell::new(96),
            opacity: Cell::new(saved.opacity),
            click_through: Cell::new(false),
            widget: Cell::new(saved.widget),
            widget_host: Cell::new(null_mut()),
            switching_widget: Cell::new(false),
            lost_desktop: Cell::new(false),
            active: Cell::new(false),
            closing: Cell::new(false),
            moving: Cell::new(false),
            tray: Cell::new(false),
            tray_version_4: Cell::new(false),
            icon,
            taskbar_created: unsafe { RegisterWindowMessageW(w!("TaskbarCreated")) },
            status: Cell::new(Status::Loading),
            browser_dirty: Cell::new(true),
            dispatch_browser: Cell::new(null()),
            live_bounds_queued: Cell::new(false),
            retry: Cell::new(false),
            finish_update: Cell::new(false),
            focus: Cell::new(None),
        }
    }

    fn configure(&self, instance: HINSTANCE) -> Result<(), String> {
        let hwnd = self.hwnd.get();
        let dpi = unsafe { GetDpiForWindow(hwnd) };
        self.dpi.set(if dpi == 0 { 96 } else { dpi });
        let controls = Controls::create(hwnd, instance, self.opacity.get())?;
        self.chrome.controls.set(controls);
        self.chrome.update_font(self.dpi.get());
        self.layout();
        self.apply_style();
        self.add_tray();
        if self.widget.get() && !self.attach_widget() {
            // Retain the preference so a subsequent start can try again.
            self.update_hide_label();
        }
        unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
        self.send_to_bottom();
        Ok(())
    }

    fn layout(&self) {
        let mut rect = RECT::default();
        if unsafe { GetClientRect(self.hwnd.get(), &mut rect) } != 0 {
            self.chrome.layout(
                rect.right,
                rect.bottom,
                self.dpi.get(),
                self.click_through.get(),
                self.is_widget(),
                self.saved.get().frame,
            );
            self.changed_bounds();
            unsafe { InvalidateRect(self.hwnd.get(), null(), 0) };
        }
    }

    fn changed_bounds(&self) {
        self.browser_dirty.set(true);
        if self.moving.get()
            && !self.live_bounds_queued.replace(true)
            && unsafe { PostMessageW(self.hwnd.get(), LIVE_BOUNDS, 0, 0) } == 0
        {
            self.live_bounds_queued.set(false);
        }
    }

    fn update_live_bounds(&self) {
        self.live_bounds_queued.set(false);
        if !self.moving.get() || self.status.get() != Status::Ready {
            return;
        }
        let browser = self.dispatch_browser.replace(null());
        if !browser.is_null() {
            // DispatchMessage holds this shared borrow across the move/resize loop.
            // Temporarily clearing the slot leaves nested messages free to queue work.
            let view = self.chrome.content.get();
            unsafe { &*browser }.bounds(view.x, view.y, view.width, view.height);
            self.dispatch_browser.set(browser);
        }
    }

    fn bounds(&self) -> Option<Bounds> {
        let mut rect = RECT::default();
        (unsafe { GetWindowRect(self.hwnd.get(), &mut rect) } != 0).then(|| Bounds::from_rect(rect))
    }

    fn visible(&self) -> bool {
        let hwnd = self.hwnd.get();
        unsafe { IsWindowVisible(hwnd) != 0 && IsIconic(hwnd) == 0 }
    }

    fn set_bounds(&self, bounds: Bounds) {
        unsafe {
            let mut point = POINT {
                x: bounds.x,
                y: bounds.y,
            };
            let host = GetParent(self.hwnd.get());
            if !host.is_null() && ScreenToClient(host, &mut point) == 0 {
                return;
            }
            SetWindowPos(
                self.hwnd.get(),
                null_mut(),
                point.x,
                point.y,
                bounds.width,
                bounds.height,
                SWP_NOACTIVATE | SWP_NOZORDER,
            );
        }
    }

    fn recover_bounds(&self) {
        if let Some(bounds) = self.bounds() {
            let recovered = layout::constrain(bounds, &layout::work_areas());
            if bounds != recovered {
                self.set_bounds(recovered);
            }
        }
    }

    fn save(&self) {
        let hwnd = self.hwnd.get();
        unsafe { KillTimer(hwnd, SAVE_TIMER) };
        let _ = self.write_layout(self.saved.get().frame);
    }

    fn write_layout(&self, frame: Frame) -> Option<()> {
        if self.switching_widget.get() || unsafe { IsIconic(self.hwnd.get()) } != 0 {
            return None;
        }
        let current = Layout {
            bounds: self.bounds()?,
            opacity: self.opacity.get(),
            widget: self.widget.get(),
            frame,
        };
        if current != self.saved.get() {
            current.save(&self.path).ok()?;
            self.saved.set(current);
        }
        Some(())
    }

    fn apply_style(&self) {
        let hwnd = self.hwnd.get();
        let locked = (WS_EX_TRANSPARENT | WS_EX_NOACTIVATE) as i32;
        unsafe {
            let style = GetWindowLongW(hwnd, GWL_EXSTYLE);
            let next = if self.click_through.get() || self.is_widget() {
                style | locked
            } else {
                style & !locked
            };
            if style != next {
                SetWindowLongW(hwnd, GWL_EXSTYLE, next);
            }
            let alpha = (self.opacity.get() * 255 + 50) / 100;
            SetLayeredWindowAttributes(hwnd, 0, alpha as u8, LWA_ALPHA);
        }
    }

    fn send_to_bottom(&self) {
        if self.is_widget() || self.switching_widget.get() {
            return;
        }
        unsafe {
            SetWindowPos(
                self.hwnd.get(),
                HWND_BOTTOM,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
        }
    }

    fn is_widget(&self) -> bool {
        !self.widget_host.get().is_null()
    }

    fn update_hide_label(&self) {
        chrome::set_text(
            self.chrome.controls.get().hide,
            if self.widget.get() {
                "위젯 복귀"
            } else {
                "숨기기"
            },
        );
    }

    fn change_widget_parent(&self, host: HWND) -> bool {
        let hwnd = self.hwnd.get();
        let bounds = self.bounds().unwrap_or(self.saved.get().bounds);
        let visible = self.visible();
        self.switching_widget.set(true);
        if visible {
            unsafe { ShowWindow(hwnd, SW_HIDE) };
        }
        if widget::reparent(hwnd, host) {
            self.widget_host.set(host);
        } else {
            // Return to a normal window if Explorer refused the attachment.
            widget::reparent(hwnd, null_mut());
            self.widget_host.set(null_mut());
        }
        self.apply_style();
        self.set_bounds(bounds);
        self.layout();
        self.update_hide_label();
        unsafe {
            SetWindowPos(
                hwnd,
                if self.is_widget() {
                    HWND_TOP
                } else {
                    HWND_BOTTOM
                },
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
            if self.is_widget() {
                SetTimer(hwnd, DESKTOP_TIMER, 2500, None);
            } else {
                KillTimer(hwnd, DESKTOP_TIMER);
            }
            if visible {
                ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            }
        }
        self.switching_widget.set(false);
        if self.tray.get() {
            unsafe { Shell_NotifyIconW(NIM_MODIFY, &self.tray_icon()) };
        }
        self.widget_host.get() == host
    }

    fn attach_widget(&self) -> bool {
        if !self.tray.get() {
            return false;
        }
        let Some(host) = widget::desktop_host(self.hwnd.get()) else {
            return false;
        };
        self.set_click_through(false);
        self.active.set(false);
        self.change_widget_parent(host)
    }

    fn restore_widget(&self) {
        if !self.attach_widget() {
            self.widget.set(false);
            self.update_hide_label();
            self.save();
            unsafe {
                MessageBoxW(
                    self.hwnd.get(),
                    w!("이 Windows 환경에서는 위젯을 바탕화면에 붙일 수 없어 일반 창으로 열었어요."),
                    TITLE,
                    MB_ICONINFORMATION,
                );
            }
            return;
        }
        self.widget.set(true);
        self.update_hide_label();
        unsafe { ShowWindow(self.hwnd.get(), SW_SHOWNOACTIVATE) };
        self.save();
    }

    fn toggle_widget(&self) {
        if self.widget.get() {
            self.widget.set(false);
            if self.is_widget() {
                self.change_widget_parent(null_mut());
            }
            self.update_hide_label();
            unsafe { ShowWindow(self.hwnd.get(), SW_SHOWNOACTIVATE) };
            self.save();
        } else {
            self.restore_widget();
        }
    }

    fn check_widget_host(&self) {
        let host = self.widget_host.get();
        if host.is_null() {
            return;
        }
        if unsafe { GetParent(self.hwnd.get()) != host }
            || widget::desktop_host(self.hwnd.get()) != Some(host)
        {
            let bounds = self.saved.get().bounds;
            self.change_widget_parent(null_mut());
            self.set_bounds(layout::constrain(bounds, &layout::work_areas()));
            self.add_tray();
            unsafe { ShowWindow(self.hwnd.get(), SW_SHOWNOACTIVATE) };
            if !self.attach_widget() {
                self.widget.set(false);
                self.update_hide_label();
                self.save();
            }
        }
    }

    fn tray_icon(&self) -> NOTIFYICONDATAW {
        let mut item = NOTIFYICONDATAW {
            cbSize: size_of::<NOTIFYICONDATAW>() as u32,
            hWnd: self.hwnd.get(),
            uID: 1,
            uFlags: NIF_ICON | NIF_MESSAGE | NIF_TIP | NIF_SHOWTIP,
            uCallbackMessage: TRAY,
            hIcon: self.icon,
            ..Default::default()
        };
        let tip = if self.is_widget() {
            "둘이 쓰는 달력 · 바탕화면 위젯"
        } else if self.click_through.get() {
            "둘이 쓰는 달력 · 클릭 통과 중"
        } else {
            "둘이 쓰는 달력"
        };
        for (slot, code) in item.szTip.iter_mut().zip(tip.encode_utf16()) {
            *slot = code;
        }
        item
    }

    fn add_tray(&self) {
        let mut item = self.tray_icon();
        let added = unsafe { Shell_NotifyIconW(NIM_ADD, &item) } != 0;
        let was_added = self.tray.replace(added);
        if added {
            item.Anonymous.uVersion = NOTIFYICON_VERSION_4;
            self.tray_version_4
                .set(unsafe { Shell_NotifyIconW(NIM_SETVERSION, &item) } != 0);
        } else {
            self.set_click_through(false);
            if was_added && !self.visible() && !self.closing.get() {
                unsafe { ShowWindow(self.hwnd.get(), SW_SHOWNOACTIVATE) };
                self.send_to_bottom();
            }
        }
        let controls = self.chrome.controls.get();
        unsafe {
            EnableWindow(controls.click_through, i32::from(added));
            EnableWindow(controls.hide, i32::from(added));
        }
    }

    fn set_click_through(&self, enabled: bool) {
        if enabled && !self.tray.get() {
            return;
        }
        if self.click_through.replace(enabled) == enabled {
            return;
        }
        if enabled {
            self.save();
            self.active.set(false);
        }
        self.apply_style();
        if enabled {
            self.send_to_bottom();
        }
        let label = if enabled {
            "트레이에서 해제"
        } else {
            "클릭 통과"
        };
        chrome::set_text(self.chrome.controls.get().click_through, label);
        self.layout();
        if self.tray.get() {
            unsafe { Shell_NotifyIconW(NIM_MODIFY, &self.tray_icon()) };
        }
        self.browser_dirty.set(true);
    }

    fn show_from_tray(&self) {
        let hwnd = self.hwnd.get();
        if self.is_widget() {
            self.change_widget_parent(null_mut());
        }
        self.recover_bounds();
        self.set_click_through(false);
        unsafe {
            ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            SetWindowPos(
                hwnd,
                HWND_TOP,
                0,
                0,
                0,
                0,
                SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
            );
            SetForegroundWindow(hwnd);
        }
        self.active.set(unsafe { GetForegroundWindow() } == hwnd);
        self.focus.set(Some(Focus::Browser));
        self.browser_dirty.set(true);
    }

    fn hide(&self) {
        if self.tray.get() {
            self.save();
            unsafe { ShowWindow(self.hwnd.get(), SW_HIDE) };
        }
    }

    fn tray_menu(&self, point: POINT) {
        let hwnd = self.hwnd.get();
        unsafe {
            let menu = CreatePopupMenu();
            if menu.is_null() {
                return;
            }
            let locked = self.click_through.get();
            AppendMenuW(menu, MF_STRING, EDIT_MENU as usize, w!("달력 편집"));
            AppendMenuW(
                menu,
                MF_STRING
                    | if self.is_widget() { MF_GRAYED } else { 0 }
                    | if locked || self.is_widget() {
                        MF_CHECKED
                    } else {
                        0
                    },
                LOCK_MENU as usize,
                w!("클릭 통과"),
            );
            AppendMenuW(
                menu,
                MF_STRING,
                VISIBILITY_MENU as usize,
                if self.visible() {
                    w!("달력 숨기기")
                } else {
                    w!("달력 표시")
                },
            );
            AppendMenuW(
                menu,
                MF_STRING | if self.widget.get() { MF_CHECKED } else { 0 },
                WIDGET_MENU as usize,
                w!("바탕화면 위젯"),
            );
            AppendMenuW(menu, MF_SEPARATOR, 0, null());
            if self.path.parent().is_some_and(|p| p.ends_with("Desktop")) {
                AppendMenuW(
                    menu,
                    MF_STRING,
                    CALENDAR_TASK_MENU as usize,
                    w!("CalendarTask 연결…"),
                );
            }
            let startup = crate::startup::Startup::installed();
            if let Some(app) = &startup {
                let checked = app.enabled().unwrap_or(false);
                AppendMenuW(
                    menu,
                    MF_STRING | if checked { MF_CHECKED } else { 0 },
                    STARTUP_MENU as usize,
                    w!("Windows 로그인 시 자동 실행"),
                );
                AppendMenuW(
                    menu,
                    MF_STRING,
                    ADDRESS_MENU as usize,
                    w!("달력 주소 설정…"),
                );
                AppendMenuW(menu, MF_SEPARATOR, 0, null());
            }
            AppendMenuW(menu, MF_STRING, EXIT_MENU as usize, w!("종료"));
            let previous = GetForegroundWindow();
            // The widget is a child of Explorer. Use a short-lived popup owned
            // by this thread to receive menu focus while it's pinned.
            let menu_owner = if self.is_widget() {
                CreateWindowExW(
                    WS_EX_TOOLWINDOW,
                    w!("STATIC"),
                    null(),
                    WS_POPUP,
                    0,
                    0,
                    0,
                    0,
                    null_mut(),
                    null_mut(),
                    GetModuleHandleW(null()),
                    null(),
                )
            } else {
                hwnd
            };
            if menu_owner.is_null() {
                DestroyMenu(menu);
                return;
            }
            SetForegroundWindow(menu_owner);
            let choice = TrackPopupMenu(
                menu,
                TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_NONOTIFY,
                point.x,
                point.y,
                0,
                menu_owner,
                null(),
            );
            DestroyMenu(menu);
            PostMessageW(menu_owner, WM_NULL, 0, 0);
            if menu_owner != hwnd {
                DestroyWindow(menu_owner);
            }
            match choice {
                EDIT_MENU => self.show_from_tray(),
                LOCK_MENU => self.set_click_through(!locked),
                VISIBILITY_MENU if self.visible() => self.hide(),
                VISIBILITY_MENU if self.is_widget() => {
                    ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                }
                VISIBILITY_MENU => self.show_from_tray(),
                STARTUP_MENU | ADDRESS_MENU => {
                    if let Some(app) = startup {
                        let result = if choice == STARTUP_MENU {
                            app.toggle()
                        } else {
                            app.settings()
                        };
                        if result.is_err() {
                            MessageBoxW(hwnd, w!("설정을 변경하지 못했습니다. 설치 상태와 Windows 시작 앱 설정을 확인하세요."), TITLE, MB_ICONWARNING);
                        }
                    }
                }
                CALENDAR_TASK_MENU => crate::calendar_task::configure(hwnd),
                EXIT_MENU => self.close(),
                WIDGET_MENU => self.toggle_widget(),
                _ => {}
            }
            if choice != EDIT_MENU
                && choice != VISIBILITY_MENU
                && GetForegroundWindow() == hwnd
                && previous != hwnd
                && !previous.is_null()
            {
                SetForegroundWindow(previous);
            }
            if self.tray.get() && GetForegroundWindow() != hwnd {
                Shell_NotifyIconW(NIM_SETFOCUS, &self.tray_icon());
            }
        }
    }

    fn browser_status(&self, status: Status) {
        self.status.set(status);
        let (text, retry) = match status {
            Status::Loading => (w!("달력 불러오는 중…"), false),
            Status::Ready => (w!(""), false),
            Status::InitializationFailed => (
                w!("달력을 열 수 없습니다. WebView2 Runtime과 로컬 앱 데이터 폴더를 확인한 뒤 다시 시도하세요."),
                true,
            ),
            Status::NavigationFailed => (
                w!("달력에 연결할 수 없습니다. 서버 주소·연결·HTTPS 인증서를 확인한 뒤 다시 시도하세요."),
                true,
            ),
        };
        chrome::set_status(
            self.chrome.controls.get(),
            text,
            retry,
            status == Status::Ready,
        );
        unsafe { InvalidateRect(self.hwnd.get(), null(), 0) };
        self.browser_dirty.set(true);
    }

    fn close(&self) {
        self.closing.set(true);
        unsafe { PostMessageW(self.hwnd.get(), WM_NULL, 0, 0) };
    }

    fn tab(&self, msg: &MSG) -> bool {
        if msg.message != WM_KEYDOWN
            || msg.wParam != usize::from(VK_TAB)
            || self.click_through.get()
        {
            return false;
        }
        let ready = self.status.get() == Status::Ready;
        let order = self.tab_order();
        let n = order.iter().flatten().count();
        if n == 0 {
            return false;
        }
        let backwards = unsafe { GetKeyState(i32::from(VK_SHIFT)) } < 0;
        let Some(index) = order
            .iter()
            .flatten()
            .position(|control| *control == msg.hwnd)
        else {
            if msg.hwnd == self.hwnd.get() {
                self.focus.set(Some(Focus::KeyboardControl(backwards)));
                return true;
            }
            return false;
        };
        let next = if backwards {
            index.checked_sub(1)
        } else {
            (index + 1 < n).then_some(index + 1)
        };
        if let Some(control) = next.and_then(|index| order.iter().flatten().nth(index)) {
            unsafe { SetFocus(*control) };
        } else if ready {
            self.focus.set(Some(Focus::Tab(backwards)));
        } else {
            self.focus.set(Some(Focus::KeyboardControl(!backwards)));
        }
        true
    }

    fn tab_order(&self) -> [Option<HWND>; 4] {
        let controls = self.chrome.controls.get();
        [
            controls.opacity,
            controls.click_through,
            controls.hide,
            controls.retry,
        ]
        .map(|hwnd| {
            (unsafe { IsWindowVisible(hwnd) != 0 && IsWindowEnabled(hwnd) != 0 }).then_some(hwnd)
        })
    }

    fn hit_test(&self, screen: LPARAM) -> LRESULT {
        if self.click_through.get() || self.is_widget() {
            return HTTRANSPARENT as LRESULT;
        }
        let mut point = unpack_point(screen);
        let mut client = RECT::default();
        let hwnd = self.hwnd.get();
        unsafe {
            ScreenToClient(hwnd, &mut point);
            GetClientRect(hwnd, &mut client);
        }
        let s = |value| scale(value, self.dpi.get());
        let horizontal = if point.x < s(6) {
            -1
        } else if point.x >= client.right - s(6) {
            1
        } else {
            0
        };
        let vertical = if point.y < s(3) {
            -1
        } else if point.y >= client.bottom - s(9) {
            1
        } else {
            0
        };
        let hit = match (horizontal, vertical) {
            (-1, -1) => HTTOPLEFT,
            (1, -1) => HTTOPRIGHT,
            (-1, 1) => HTBOTTOMLEFT,
            (1, 1) => HTBOTTOMRIGHT,
            (_, -1) => HTTOP,
            (_, 1) => HTBOTTOM,
            (-1, _) => HTLEFT,
            (1, _) => HTRIGHT,
            _ if point.y < self.chrome.content.get().y
                && point.x < self.chrome.drag_right.get() =>
            {
                HTCAPTION
            }
            _ => HTCLIENT,
        };
        hit as LRESULT
    }
}

pub fn show_running() {
    let find = |parent| unsafe {
        let mut window = null_mut();
        loop {
            window = FindWindowExW(parent, window, CLASS, null());
            if window.is_null() {
                return false;
            }
            let mut pid = 0;
            GetWindowThreadProcessId(window, &mut pid);
            if pid == std::process::id() {
                return PostMessageW(window, SHOW_FROM_TRAY, 0, 0) != 0;
            }
        }
    };
    unsafe {
        let shell = GetShellWindow();
        if find(null_mut()) || (!shell.is_null() && find(shell)) {
            return;
        }
        let mut worker = null_mut();
        loop {
            worker = FindWindowExW(null_mut(), worker, w!("WorkerW"), null());
            if worker.is_null() || find(worker) {
                break;
            }
        }
    }
}

pub fn run(options: Options) -> Result<(), String> {
    if run_window(&options, true)? {
        // Explorer can destroy child windows on restart. Open a regular window
        // with the same profile and last saved geometry if this happens.
        run_window(&options, false)?;
    }
    Ok(())
}

pub(crate) fn frame_settings(hwnd: HWND, update: Option<Frame>) -> Option<(Frame, bool)> {
    // The bridge receives messages on the window thread. The owning Box outlives the HWND.
    let data = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const Window;
    let window = unsafe { data.as_ref() }?;
    if window.closing.get() {
        return None;
    }
    if let Some(frame) = update.filter(|frame| *frame != window.saved.get().frame) {
        window.write_layout(frame)?;
        window.layout();
    }
    Some((window.saved.get().frame, window.chrome.high_contrast()))
}

fn run_window(options: &Options, restore_widget: bool) -> Result<bool, String> {
    let instance = unsafe { GetModuleHandleW(null()) };
    if instance.is_null() {
        return Err(last_error("달력 앱 모듈을 찾을 수 없습니다"));
    }
    unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    let common = INITCOMMONCONTROLSEX {
        dwSize: size_of::<INITCOMMONCONTROLSEX>() as u32,
        dwICC: ICC_BAR_CLASSES | ICC_STANDARD_CLASSES,
    };
    if unsafe { InitCommonControlsEx(&common) } == 0 {
        return Err(last_error("달력 조절 도구를 초기화할 수 없습니다"));
    }
    let icon = unsafe {
        let resource = LoadIconW(instance, 1usize as PCWSTR);
        if resource.is_null() {
            LoadIconW(null_mut(), IDI_APPLICATION)
        } else {
            resource
        }
    };
    let path = options.data.join("window.json");
    let mut saved = Layout::restore(&path, &layout::work_areas());
    saved.widget &= restore_widget;
    let window = Box::new(Window::new(path, saved, icon));
    let class = WNDCLASSEXW {
        cbSize: size_of::<WNDCLASSEXW>() as u32,
        style: CS_DBLCLKS,
        lpfnWndProc: Some(window_proc),
        hInstance: instance,
        hIcon: icon,
        hIconSm: icon,
        hCursor: unsafe { LoadCursorW(null_mut(), IDC_ARROW) },
        lpszClassName: CLASS,
        ..Default::default()
    };
    if unsafe { RegisterClassExW(&class) } == 0 {
        return Err(last_error("달력 창 클래스를 등록할 수 없습니다"));
    }
    let bounds = saved.bounds;
    let hwnd = unsafe {
        CreateWindowExW(
            WS_EX_TOOLWINDOW | WS_EX_LAYERED,
            CLASS,
            TITLE,
            WS_POPUP | WS_SYSMENU | WS_THICKFRAME | WS_CLIPCHILDREN,
            bounds.x,
            bounds.y,
            bounds.width,
            bounds.height,
            null_mut(),
            null_mut(),
            instance,
            (&*window as *const Window).cast(),
        )
    };
    if hwnd.is_null() {
        let error = last_error("달력 창을 만들 수 없습니다");
        unsafe { UnregisterClassW(CLASS, instance) };
        return Err(error);
    }
    let result = window
        .configure(instance)
        .and_then(|()| message_loop(&window, options));
    if !window.hwnd.get().is_null() {
        if window.tray.get() {
            unsafe { Shell_NotifyIconW(NIM_DELETE, &window.tray_icon()) };
        }
        window.save();
        window.closing.set(true);
        unsafe { DestroyWindow(hwnd) };
    }
    unsafe { UnregisterClassW(CLASS, instance) };
    result.map(|()| window.lost_desktop.get())
}

fn message_loop(window: &Window, options: &Options) -> Result<(), String> {
    let mut browser = open_browser(window, options);
    let mut msg = MSG::default();
    loop {
        if window.closing.get() {
            return Ok(());
        }
        // Drain queued work with no Browser borrow available to nested window messages.
        if window.retry.replace(false) {
            window.browser_status(Status::Loading);
            if let Some(browser) = &browser {
                browser.retry();
            } else {
                browser = open_browser(window, options);
            }
            continue;
        }
        if window.finish_update.replace(false) {
            if let Some(browser) = &browser {
                browser.finish_update();
            }
            continue;
        }
        if window.browser_dirty.replace(false) {
            if let Some(browser) = &browser {
                let view = window.chrome.content.get();
                let visible = window.visible() && window.status.get() == Status::Ready;
                browser.bounds(view.x, view.y, view.width, view.height);
                browser.visibility(
                    visible,
                    visible && window.active.get() && !window.click_through.get(),
                );
            }
            continue;
        }
        if let Some(focus) = window.focus.take() {
            if window.visible() && window.active.get() && !window.click_through.get() {
                match (focus, &browser) {
                    (Focus::Browser, Some(browser)) if window.status.get() == Status::Ready => {
                        browser.focus()
                    }
                    (Focus::Tab(backwards), Some(browser))
                        if window.status.get() == Status::Ready =>
                    {
                        browser.focus_tab(backwards)
                    }
                    (focus, _) => {
                        let order = window.tab_order();
                        let mut controls = order.iter().flatten();
                        let next = if matches!(focus, Focus::KeyboardControl(true)) {
                            controls.last()
                        } else {
                            controls.next()
                        };
                        if let Some(control) = next {
                            unsafe { SetFocus(*control) };
                        }
                    }
                }
            }
            continue;
        }
        let result = unsafe { GetMessageW(&mut msg, null_mut(), 0, 0) };
        if result == 0 {
            return Ok(());
        }
        if result < 0 {
            return Err(last_error("달력 창 메시지를 읽을 수 없습니다"));
        }
        if !window.tab(&msg) {
            window
                .dispatch_browser
                .set(browser.as_ref().map_or(null(), |browser| browser));
            unsafe {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            window.dispatch_browser.set(null());
        }
    }
}

fn open_browser(window: &Window, options: &Options) -> Option<Browser> {
    match Browser::new(window.hwnd.get(), options) {
        Ok(browser) => Some(browser),
        Err(_) => {
            window.browser_status(Status::InitializationFailed);
            None
        }
    }
}

unsafe extern "system" fn window_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if msg == WM_NCCREATE {
        let created = unsafe { &*(lparam as *const CREATESTRUCTW) };
        let window = created.lpCreateParams.cast::<Window>();
        unsafe { SetWindowLongPtrW(hwnd, GWLP_USERDATA, window as isize) };
        unsafe { &*window }.hwnd.set(hwnd);
        return 1;
    }
    let data = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const Window;
    if data.is_null() {
        return unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) };
    }
    // The Box is held by run until DestroyWindow finishes. Reentrant messages only
    // take shared references and copy values from Cells before making Win32 calls.
    let window = unsafe { &*data };
    let controls = window.chrome.controls.get();
    match msg {
        WM_NCCALCSIZE | WM_NCPAINT => 0,
        WM_NCHITTEST => window.hit_test(lparam),
        WM_NCACTIVATE | WM_ERASEBKGND | WM_QUERYENDSESSION => 1,
        WM_SETCURSOR if lparam as u16 == HTCAPTION as u16 => {
            unsafe { SetCursor(LoadCursorW(null_mut(), IDC_SIZEALL)) };
            1
        }
        WM_PAINT => {
            window.chrome.paint(
                hwnd,
                window.status.get() == Status::Ready,
                window.dpi.get(),
                window.saved.get().frame,
            );
            0
        }
        WM_CTLCOLORSTATIC => window.chrome.static_colors(wparam as _, lparam as _) as LRESULT,
        WM_DRAWITEM if lparam != 0 => {
            window
                .chrome
                .draw_button(unsafe { &*(lparam as *const DRAWITEMSTRUCT) });
            1
        }
        WM_GETMINMAXINFO if lparam != 0 => {
            let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTOPRIMARY) };
            let dpi = window.dpi.get();
            if let Some(area) = layout::work_area(monitor) {
                let (width, height) = area.minimum(dpi);
                unsafe {
                    (*(lparam as *mut MINMAXINFO)).ptMinTrackSize = POINT {
                        x: width,
                        y: height,
                    }
                };
            }
            0
        }
        WM_DPICHANGED if lparam != 0 => {
            window.dpi.set(u32::from(wparam as u16));
            window.chrome.update_font(window.dpi.get());
            window.set_bounds(Bounds::from_rect(unsafe { *(lparam as *const RECT) }));
            window.layout();
            if !window.moving.get() {
                window.recover_bounds();
                window.save();
            }
            0
        }
        WM_ENTERSIZEMOVE => {
            window.moving.set(true);
            0
        }
        WM_EXITSIZEMOVE => {
            window.moving.set(false);
            window.recover_bounds();
            window.save();
            0
        }
        WM_DISPLAYCHANGE | WM_SETTINGCHANGE | WM_SYSCOLORCHANGE | WM_THEMECHANGED => {
            if msg == WM_DISPLAYCHANGE
                || (msg == WM_SETTINGCHANGE && wparam as u32 == SPI_SETWORKAREA)
            {
                window.recover_bounds();
                window.save();
            }
            window.chrome.read_contrast();
            unsafe { RedrawWindow(hwnd, null(), null_mut(), RDW_INVALIDATE | RDW_ALLCHILDREN) };
            0
        }
        WM_SIZE => {
            if wparam as u32 != SIZE_MINIMIZED {
                window.layout();
            }
            window.browser_dirty.set(true);
            0
        }
        WM_MOVE => {
            window.changed_bounds();
            0
        }
        WM_SHOWWINDOW => {
            window.browser_dirty.set(true);
            0
        }
        WM_ACTIVATE => {
            let active = wparam as u16 != WA_INACTIVE as u16 && !window.click_through.get();
            window.active.set(active);
            window.browser_dirty.set(true);
            if !active && window.visible() && !window.moving.get() {
                window.send_to_bottom();
            }
            unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
        }
        WM_MOUSEACTIVATE if window.click_through.get() || window.is_widget() => {
            MA_NOACTIVATE as LRESULT
        }
        WM_HSCROLL if lparam as HWND == controls.opacity && !controls.opacity.is_null() => {
            let value = unsafe { SendMessageW(controls.opacity, TBM_GETPOS, 0, 0) } as i32;
            let opacity = value.clamp(MIN_OPACITY, 100);
            if window.opacity.replace(opacity) != opacity {
                controls.set_opacity_label(opacity);
                window.apply_style();
                unsafe { SetTimer(hwnd, SAVE_TIMER, 450, None) };
            }
            0
        }
        WM_TIMER if wparam == SAVE_TIMER => {
            window.save();
            0
        }
        WM_TIMER if wparam == DESKTOP_TIMER => {
            window.check_widget_host();
            0
        }
        WM_COMMAND if wparam == WIDGET_MENU as usize && lparam == 0 && window.tray.get() => {
            window.toggle_widget();
            0
        }
        WM_COMMAND if (wparam >> 16) as u16 == BN_CLICKED as u16 => {
            match wparam as u16 {
                chrome::CLICK_THROUGH => window.set_click_through(true),
                chrome::HIDE if window.widget.get() => window.restore_widget(),
                chrome::HIDE => window.hide(),
                chrome::RETRY
                    if matches!(
                        window.status.get(),
                        Status::InitializationFailed | Status::NavigationFailed
                    ) =>
                {
                    window.retry.set(true);
                }
                _ => {}
            }
            0
        }
        TRAY => {
            let action = lparam as u16 as u32;
            if action == WM_LBUTTONDBLCLK || action == NIN_KEYSELECT {
                window.show_from_tray();
            } else if action == WM_CONTEXTMENU
                || (!window.tray_version_4.get() && action == WM_RBUTTONUP)
            {
                let mut point = unpack_point(wparam as LPARAM);
                if !window.tray_version_4.get() || (point.x == -1 && point.y == -1) {
                    unsafe { GetCursorPos(&mut point) };
                }
                window.tray_menu(point);
            }
            0
        }
        LIVE_BOUNDS => {
            window.update_live_bounds();
            0
        }
        SHOW_FROM_TRAY => {
            window.show_from_tray();
            0
        }
        BROWSER_READY => {
            window.browser_status(Status::Ready);
            0
        }
        BROWSER_FAILED => {
            window.browser_status(if wparam == 1 {
                Status::InitializationFailed
            } else {
                Status::NavigationFailed
            });
            0
        }
        FOCUS_CHROME => {
            window.focus.set(Some(Focus::KeyboardControl(wparam != 0)));
            0
        }
        FINISH_UPDATE => {
            window.finish_update.set(true);
            0
        }
        WM_CLOSE => {
            window.close();
            0
        }
        WM_ENDSESSION if wparam != 0 => {
            window.save();
            window.close();
            0
        }
        WM_NCDESTROY => {
            if window.is_widget() && !window.closing.get() {
                window.lost_desktop.set(true);
                // Wake GetMessage even if the last window has just gone away.
                unsafe { PostThreadMessageW(GetCurrentThreadId(), WM_NULL, 0, 0) };
            }
            window.closing.set(true);
            window.hwnd.set(null_mut());
            unsafe {
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
                DefWindowProcW(hwnd, msg, wparam, lparam)
            }
        }
        _ if msg == window.taskbar_created && msg != 0 => {
            window.add_tray();
            0
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

fn unpack_point(value: LPARAM) -> POINT {
    POINT {
        x: i32::from(value as i16),
        y: i32::from((value >> 16) as i16),
    }
}

fn last_error(message: &str) -> String {
    format!("{message}. {}", io::Error::last_os_error())
}
