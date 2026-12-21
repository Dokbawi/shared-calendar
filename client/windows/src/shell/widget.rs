use std::ptr::{null, null_mut};
use windows_sys::core::w;
use windows_sys::Win32::Foundation::HWND;
use windows_sys::Win32::UI::HiDpi::{AreDpiAwarenessContextsEqual, GetWindowDpiAwarenessContext};
use windows_sys::Win32::UI::WindowsAndMessaging::*;

pub fn desktop_host(window: HWND) -> Option<HWND> {
    unsafe {
        let shell = GetShellWindow();
        if shell.is_null() {
            return None;
        }
        let mut shell_pid = 0;
        GetWindowThreadProcessId(shell, &mut shell_pid);
        if shell_pid == 0 {
            return None;
        }
        let supports = |host| {
            let mut pid = 0;
            GetWindowThreadProcessId(host, &mut pid);
            pid == shell_pid
                && IsWindowVisible(host) != 0
                && !FindWindowExW(host, null_mut(), w!("SHELLDLL_DefView"), null()).is_null()
                // SetParent can reset per-monitor DPI handling across different contexts.
                && AreDpiAwarenessContextsEqual(
                    GetWindowDpiAwarenessContext(window),
                    GetWindowDpiAwarenessContext(host),
                ) != 0
        };
        if supports(shell) {
            return Some(shell);
        }
        // Older Explorer versions put the desktop icons under a top-level WorkerW.
        let mut worker = null_mut();
        loop {
            worker = FindWindowExW(null_mut(), worker, w!("WorkerW"), null());
            if worker.is_null() {
                return None;
            }
            if supports(worker) {
                return Some(worker);
            }
        }
    }
}

pub fn reparent(window: HWND, host: HWND) -> bool {
    let style = unsafe { GetWindowLongW(window, GWL_STYLE) };
    if host.is_null() {
        unsafe {
            SetParent(window, null_mut());
            SetWindowLongW(
                window,
                GWL_STYLE,
                (style & !(WS_CHILD as i32)) | WS_POPUP as i32,
            );
        }
    } else {
        unsafe {
            SetWindowLongW(
                window,
                GWL_STYLE,
                (style & !(WS_POPUP as i32)) | WS_CHILD as i32,
            );
            SetParent(window, host);
        }
    }
    unsafe { GetParent(window) == host }
}
