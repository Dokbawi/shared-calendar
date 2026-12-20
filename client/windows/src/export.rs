use std::{env, ffi::OsString, os::windows::ffi::OsStringExt, path::PathBuf, ptr::null_mut};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HWND, LPARAM},
    System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    },
    UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetForegroundWindow, GetWindowThreadProcessId, IsIconic,
        IsWindowVisible, SetForegroundWindow, ShowWindowAsync, SW_RESTORE,
    },
};

struct Search {
    expected: [PathBuf; 2],
    target: HWND,
}

fn image_path(pid: u32) -> Option<PathBuf> {
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if process.is_null() {
        return None;
    }
    let mut buffer = vec![0u16; 32768];
    let mut length = buffer.len() as u32;
    let found = unsafe {
        let result = QueryFullProcessImageNameW(process, 0, buffer.as_mut_ptr(), &mut length);
        CloseHandle(process);
        result != 0
    };
    found.then(|| OsString::from_wide(&buffer[..length as usize]).into())
}

unsafe extern "system" fn find_calendar(window: HWND, context: LPARAM) -> i32 {
    let mut class = [0u16; 32];
    let length = GetClassNameW(window, class.as_mut_ptr(), class.len() as i32);
    if !class[..length as usize]
        .iter()
        .copied()
        .eq("xUIWindow".encode_utf16())
        || IsWindowVisible(window) == 0
    {
        return 1;
    }
    let mut pid = 0;
    GetWindowThreadProcessId(window, &mut pid);
    let search = &mut *(context as *mut Search);
    if image_path(pid).is_some_and(|path| {
        let path = path.to_string_lossy();
        search
            .expected
            .iter()
            .any(|expected| path.eq_ignore_ascii_case(&expected.to_string_lossy()))
    }) {
        search.target = window;
        return 0;
    }
    1
}

/// Activate an already-running CalendarTask window so the user can choose Export.
pub fn open() -> bool {
    let Some(appdata) = env::var_os("APPDATA").map(PathBuf::from) else {
        return false;
    };
    let mut search = Search {
        expected: [
            appdata.join("CalendarTask").join("desktopcal.exe"),
            appdata.join("DesktopCal").join("desktopcal.exe"),
        ],
        target: null_mut(),
    };
    unsafe {
        EnumWindows(Some(find_calendar), (&mut search as *mut Search) as LPARAM);
        let window = search.target;
        if window.is_null() {
            return false;
        }
        if IsIconic(window) != 0 {
            ShowWindowAsync(window, SW_RESTORE);
        }
        GetForegroundWindow() == window || SetForegroundWindow(window) != 0
    }
}
