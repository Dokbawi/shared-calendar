use super::layout::{scale, Bounds, Frame, MIN_OPACITY};
use std::cell::Cell;
use std::ptr::{null, null_mut};
use windows_sys::core::{w, PCWSTR};
use windows_sys::Win32::Foundation::{COLORREF, HINSTANCE, HWND, RECT};
use windows_sys::Win32::Graphics::Gdi::*;
use windows_sys::Win32::UI::Accessibility::{HCF_HIGHCONTRASTON, HIGHCONTRASTW};
use windows_sys::Win32::UI::Controls::*;
use windows_sys::Win32::UI::HiDpi::SystemParametersInfoForDpi;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

const SS_CENTER: u32 = 0x1;
const SS_RIGHT: u32 = 0x2;
const SS_NOPREFIX: u32 = 0x80;
const SS_CENTERIMAGE: u32 = 0x200;
const INK: COLORREF = rgb(31, 58, 51);
const CHROME: COLORREF = rgb(238, 246, 242);
const BORDER: COLORREF = rgb(174, 196, 187);
const GRIP_INK: COLORREF = rgb(108, 135, 125);

pub const CLICK_THROUGH: u16 = 101;
pub const HIDE: u16 = 102;
pub const RETRY: u16 = 103;

const fn rgb(r: u8, g: u8, b: u8) -> COLORREF {
    r as u32 | (g as u32) << 8 | (b as u32) << 16
}

#[derive(Clone, Copy, Default)]
pub struct Controls {
    pub grip: HWND,
    pub percent: HWND,
    pub opacity: HWND,
    pub click_through: HWND,
    pub hide: HWND,
    pub status: HWND,
    pub retry: HWND,
}

impl Controls {
    pub fn create(hwnd: HWND, instance: HINSTANCE, opacity: i32) -> Result<Self, String> {
        let child = |class, text, style, id: u16| unsafe {
            CreateWindowExW(
                0,
                class,
                text,
                WS_CHILD | style,
                0,
                0,
                1,
                1,
                hwnd,
                usize::from(id) as HMENU,
                instance,
                null(),
            )
        };
        let button = |id, text, visibility| {
            child(
                w!("BUTTON"),
                text,
                visibility | WS_TABSTOP | BS_OWNERDRAW as u32,
                id,
            )
        };
        let controls = Self {
            grip: child(w!("STATIC"), w!("창 이동"), WS_VISIBLE | SS_CENTERIMAGE, 0),
            percent: child(
                w!("STATIC"),
                w!("불투명도 88%"),
                WS_VISIBLE | SS_CENTERIMAGE | SS_RIGHT,
                0,
            ),
            opacity: child(
                TRACKBAR_CLASSW,
                w!("창 불투명도"),
                WS_VISIBLE | WS_TABSTOP | TBS_NOTICKS,
                0,
            ),
            click_through: button(CLICK_THROUGH, w!("클릭 통과"), WS_VISIBLE),
            hide: button(HIDE, w!("숨기기"), WS_VISIBLE),
            status: child(
                w!("STATIC"),
                w!("달력 불러오는 중…"),
                WS_VISIBLE | SS_CENTER | SS_NOPREFIX,
                0,
            ),
            retry: button(RETRY, w!("다시 시도"), 0),
        };
        if controls.handles().iter().any(|handle| handle.is_null()) {
            return Err(super::last_error("달력 창 도구를 만들 수 없습니다"));
        }
        unsafe {
            SendMessageW(controls.opacity, TBM_SETRANGEMIN, 0, MIN_OPACITY as isize);
            SendMessageW(controls.opacity, TBM_SETRANGEMAX, 0, 100);
            SendMessageW(controls.opacity, TBM_SETPAGESIZE, 0, 5);
            SendMessageW(controls.opacity, TBM_SETPOS, 1, opacity as isize);
        }
        controls.set_opacity_label(opacity);
        Ok(controls)
    }

    fn handles(self) -> [HWND; 7] {
        [
            self.grip,
            self.percent,
            self.opacity,
            self.click_through,
            self.hide,
            self.status,
            self.retry,
        ]
    }

    pub fn set_opacity_label(self, opacity: i32) {
        let text = format!("불투명도 {opacity}%");
        set_text(self.percent, &text);
    }
}

pub fn set_text(hwnd: HWND, text: &str) {
    let wide: Vec<_> = text.encode_utf16().chain([0]).collect();
    unsafe { SetWindowTextW(hwnd, wide.as_ptr()) };
}

pub struct Chrome {
    pub controls: Cell<Controls>,
    pub content: Cell<Bounds>,
    pub drag_right: Cell<i32>,
    font: Cell<HFONT>,
    high_contrast: Cell<bool>,
    chrome_brush: HBRUSH,
    pressed_brush: HBRUSH,
    border_brush: HBRUSH,
}

impl Chrome {
    pub fn new() -> Self {
        let chrome = Self {
            controls: Cell::new(Controls::default()),
            content: Cell::new(Bounds::default()),
            drag_right: Cell::new(0),
            font: Cell::new(null_mut()),
            high_contrast: Cell::new(false),
            chrome_brush: unsafe { CreateSolidBrush(CHROME) },
            pressed_brush: unsafe { CreateSolidBrush(rgb(223, 238, 229)) },
            border_brush: unsafe { CreateSolidBrush(BORDER) },
        };
        chrome.read_contrast();
        chrome
    }

    pub fn read_contrast(&self) {
        let mut contrast = HIGHCONTRASTW {
            cbSize: size_of::<HIGHCONTRASTW>() as u32,
            ..Default::default()
        };
        let ok = unsafe {
            SystemParametersInfoW(
                SPI_GETHIGHCONTRAST,
                contrast.cbSize,
                (&mut contrast as *mut HIGHCONTRASTW).cast(),
                0,
            )
        };
        self.high_contrast
            .set(ok != 0 && contrast.dwFlags & HCF_HIGHCONTRASTON != 0);
    }

    pub fn high_contrast(&self) -> bool {
        self.high_contrast.get()
    }

    pub fn update_font(&self, dpi: u32) {
        let mut metrics = NONCLIENTMETRICSW {
            cbSize: size_of::<NONCLIENTMETRICSW>() as u32,
            ..Default::default()
        };
        let ok = unsafe {
            SystemParametersInfoForDpi(
                SPI_GETNONCLIENTMETRICS,
                metrics.cbSize,
                (&mut metrics as *mut NONCLIENTMETRICSW).cast(),
                0,
                dpi,
            )
        };
        let new_font = if ok != 0 {
            unsafe { CreateFontIndirectW(&metrics.lfMessageFont) }
        } else {
            null_mut()
        };
        let font = if new_font.is_null() {
            unsafe { GetStockObject(DEFAULT_GUI_FONT) }
        } else {
            new_font
        };
        let old_font = self.font.replace(new_font);
        for hwnd in self
            .controls
            .get()
            .handles()
            .into_iter()
            .filter(|hwnd| !hwnd.is_null())
        {
            unsafe { SendMessageW(hwnd, WM_SETFONT, font as usize, 1) };
        }
        if !old_font.is_null() {
            unsafe { DeleteObject(old_font) };
        }
    }

    pub fn layout(
        &self,
        width: i32,
        height: i32,
        dpi: u32,
        locked: bool,
        widget: bool,
        frame: Frame,
    ) {
        let s = |value| scale(value, dpi);
        let control_scale = (((width.max(0) * 96) / 360) as u32).min(dpi);
        let c = |value| scale(value, control_scale);
        let padding = s(6);
        let top_inset = (s(frame.width) - s(3)).max(0);
        let header = if widget { padding } else { s(32) + top_inset };
        let hide = width - padding - c(74);
        let lock_width = c(if locked { 104 } else { 74 });
        let lock = hide - c(3) - lock_width;
        let opacity = lock - c(3 + 74);
        let percent = opacity - c(4 + 86);
        self.drag_right.set(percent.max(0));
        let controls = self.controls.get();
        for hwnd in [
            controls.grip,
            controls.percent,
            controls.opacity,
            controls.click_through,
            controls.hide,
        ] {
            unsafe { ShowWindow(hwnd, if widget { SW_HIDE } else { SW_SHOWNOACTIVATE }) };
        }
        let place = |hwnd: HWND, x, y, w: i32, h: i32| {
            if !hwnd.is_null() {
                unsafe {
                    SetWindowPos(
                        hwnd,
                        null_mut(),
                        x,
                        y,
                        w.max(1),
                        h.max(1),
                        SWP_NOACTIVATE | SWP_NOZORDER,
                    );
                }
            }
        };
        let toolbar_y = s(3) + top_inset;
        let button_y = s(4) + top_inset;
        place(controls.grip, s(19), toolbar_y, percent - s(19), s(29));
        place(controls.percent, percent, toolbar_y, c(86), s(29));
        place(controls.opacity, opacity, toolbar_y, c(74), s(29));
        place(controls.click_through, lock, button_y, lock_width, s(27));
        place(controls.hide, hide, button_y, c(74), s(27));
        let content = Bounds {
            x: padding,
            y: header,
            width: (width - 2 * padding).max(1),
            height: (height - header - s(9)).max(1),
        };
        self.content.set(content);
        place(
            controls.status,
            content.x + s(16),
            content.y + (content.height / 2 - s(32)).max(0),
            content.width - s(32),
            s(64),
        );
        place(
            controls.retry,
            content.x,
            content.y + (content.height - s(34)).max(0),
            content.width,
            s(34),
        );
    }

    pub fn static_colors(&self, dc: HDC, hwnd: HWND) -> HBRUSH {
        let status = hwnd == self.controls.get().status;
        let (ink, background) = if status {
            (unsafe { GetSysColor(COLOR_WINDOWTEXT) }, unsafe {
                GetSysColorBrush(COLOR_WINDOW)
            })
        } else if self.high_contrast.get() {
            (unsafe { GetSysColor(COLOR_BTNTEXT) }, unsafe {
                GetSysColorBrush(COLOR_BTNFACE)
            })
        } else {
            (INK, self.chrome_brush)
        };
        unsafe {
            SetBkMode(dc, TRANSPARENT as i32);
            SetTextColor(dc, ink);
        }
        background
    }

    pub fn paint(&self, hwnd: HWND, ready: bool, dpi: u32, frame: Frame) {
        let mut paint = PAINTSTRUCT::default();
        unsafe {
            let dc = BeginPaint(hwnd, &mut paint);
            if !dc.is_null() {
                FillRect(
                    dc,
                    &paint.rcPaint,
                    self.static_colors(dc, self.controls.get().grip),
                );
                let content = self.content.get();
                let right = content.x + content.width;
                let bottom = content.y + content.height;
                let thickness = scale(frame.width, dpi);
                if !ready {
                    let rect = RECT {
                        left: content.x,
                        top: content.y,
                        right,
                        bottom,
                    };
                    FillRect(dc, &rect, GetSysColorBrush(COLOR_WINDOW));
                }
                let grip = if self.high_contrast.get() {
                    GetSysColor(COLOR_WINDOWTEXT)
                } else {
                    GRIP_INK
                };
                let pen = CreatePen(PS_SOLID, 1, grip);
                if !pen.is_null() {
                    let old = SelectObject(dc, pen);
                    let x = right + scale(3, dpi).min(scale(6, dpi) - thickness - 1);
                    let y = bottom + scale(6, dpi).min(scale(9, dpi) - thickness - 1);
                    for size in [3, 6, 9] {
                        let length = scale(size, dpi);
                        MoveToEx(dc, x - length, y, null_mut());
                        LineTo(dc, x, y - length);
                    }
                    SelectObject(dc, old);
                    DeleteObject(pen);
                }
                let mut edge = RECT::default();
                if GetClientRect(hwnd, &mut edge) != 0 {
                    let brush = if self.high_contrast.get() {
                        GetSysColorBrush(COLOR_BTNTEXT)
                    } else {
                        SetDCBrushColor(dc, frame.color_ref());
                        GetStockObject(DC_BRUSH)
                    };
                    for _ in 0..thickness {
                        FrameRect(dc, &edge, brush);
                        InflateRect(&mut edge, -1, -1);
                    }
                }
            }
            EndPaint(hwnd, &paint);
        }
    }

    pub fn draw_button(&self, button: &DRAWITEMSTRUCT) {
        let contrast = self.high_contrast.get();
        let pressed = button.itemState & ODS_SELECTED != 0;
        unsafe {
            let dc = button.hDC;
            let fill = if contrast {
                GetSysColorBrush(COLOR_BTNFACE)
            } else if pressed {
                self.pressed_brush
            } else {
                GetStockObject(WHITE_BRUSH)
            };
            let border = if contrast {
                GetSysColorBrush(COLOR_WINDOWTEXT)
            } else {
                self.border_brush
            };
            FillRect(dc, &button.rcItem, fill);
            FrameRect(dc, &button.rcItem, border);
            SetTextColor(
                dc,
                if button.itemState & ODS_DISABLED != 0 {
                    GetSysColor(COLOR_GRAYTEXT)
                } else if contrast {
                    GetSysColor(COLOR_BTNTEXT)
                } else {
                    INK
                },
            );
            SetBkMode(dc, TRANSPARENT as i32);
            let mut text = [0u16; 48];
            let len = GetWindowTextW(button.hwndItem, text.as_mut_ptr(), text.len() as i32);
            let mut rect = button.rcItem;
            let font = SendMessageW(button.hwndItem, WM_GETFONT, 0, 0) as HFONT;
            let old = if font.is_null() {
                null_mut()
            } else {
                SelectObject(dc, font)
            };
            DrawTextW(
                dc,
                text.as_ptr(),
                len,
                &mut rect,
                DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
            );
            if !old.is_null() {
                SelectObject(dc, old);
            }
            if button.itemState & ODS_FOCUS != 0 {
                InflateRect(&mut rect, -3, -3);
                DrawFocusRect(dc, &rect);
            }
        }
    }
}

impl Drop for Chrome {
    fn drop(&mut self) {
        for handle in [
            self.font.get(),
            self.chrome_brush,
            self.pressed_brush,
            self.border_brush,
        ] {
            if !handle.is_null() {
                unsafe { DeleteObject(handle) };
            }
        }
    }
}

pub fn set_status(controls: Controls, text: PCWSTR, retry: bool, ready: bool) {
    unsafe {
        SetWindowTextW(controls.status, text);
        ShowWindow(controls.status, if ready { SW_HIDE } else { SW_SHOWNA });
        ShowWindow(controls.retry, if retry { SW_SHOWNA } else { SW_HIDE });
    }
}
