#![cfg_attr(not(test), windows_subsystem = "windows")]

use std::{cell::RefCell, env, process::Command, ptr::null_mut};
use url::{Host, Url};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{HWND, LPARAM, WPARAM},
        System::LibraryLoader::GetModuleHandleW,
        UI::{Controls::EM_LIMITTEXT, Input::KeyboardAndMouse::SetFocus, WindowsAndMessaging::*},
    },
};

const DIALOG: u16 = 101;
const ADDRESS: i32 = 1001;
const STATUS: i32 = 1002;
// HTTPS scheme, 253-character DNS name, optional port and slash.
const MAX_ORIGIN_LEN: usize = 8 + 253 + 6 + 1;

thread_local! {
    static ORIGIN: RefCell<Option<String>> = const { RefCell::new(None) };
}

fn canonical_origin(input: &str) -> Option<String> {
    let (scheme, authority) = input.strip_suffix('/').unwrap_or(input).split_once("://")?;
    if input.len() > MAX_ORIGIN_LEN || !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    let hostname = if let Some((host, port)) = authority.split_once(':') {
        if port.is_empty()
            || port.len() > 5
            || !port.bytes().all(|b| b.is_ascii_digit())
            || port.parse::<u16>().ok()? == 0
        {
            return None;
        }
        host
    } else {
        authority
    };
    if hostname.len() > 253
        || !hostname.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
    {
        return None;
    }
    let url = Url::parse(input).ok()?;
    match url.host()? {
        Host::Domain(domain) if domain.eq_ignore_ascii_case(hostname) => {
            Some(url.origin().ascii_serialization())
        }
        _ => None,
    }
}

unsafe extern "system" fn address_dialog(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    _lparam: LPARAM,
) -> isize {
    match message {
        WM_INITDIALOG => {
            SendDlgItemMessageW(window, ADDRESS, EM_LIMITTEXT, 4096, 0);
            1
        }
        WM_COMMAND if i32::from(wparam as u16) == IDOK => {
            let mut text = [0u16; MAX_ORIGIN_LEN + 2];
            let len =
                GetDlgItemTextW(window, ADDRESS, text.as_mut_ptr(), text.len() as i32) as usize;
            let origin = if len <= MAX_ORIGIN_LEN {
                String::from_utf16(&text[..len])
                    .ok()
                    .and_then(|s| canonical_origin(&s))
            } else {
                None
            };
            SetDlgItemTextW(window, ADDRESS, w!(""));
            if let Some(origin) = origin {
                ORIGIN.with(|slot| *slot.borrow_mut() = Some(origin));
                EndDialog(window, IDOK as isize);
            } else {
                SetDlgItemTextW(
                    window,
                    STATUS,
                    w!("소유자에게 받은 HTTPS 달력 주소를 다시 입력하세요."),
                );
                SetFocus(GetDlgItem(window, ADDRESS));
            }
            1
        }
        WM_COMMAND if i32::from(wparam as u16) == IDCANCEL => {
            EndDialog(window, IDCANCEL as isize);
            1
        }
        WM_CLOSE => {
            EndDialog(window, IDCANCEL as isize);
            1
        }
        _ => 0,
    }
}

fn start_calendar() -> Result<(), ()> {
    let launcher = env::current_exe().map_err(|_| ())?;
    let folder = launcher.parent().ok_or(())?;
    let app = folder.join("SharedCalendar.Desktop.exe");
    if !app.is_file() {
        return Err(());
    }
    let result = unsafe {
        DialogBoxParamW(
            GetModuleHandleW(std::ptr::null()),
            usize::from(DIALOG) as *const u16,
            null_mut(),
            Some(address_dialog),
            0,
        )
    };
    match result as i32 {
        IDCANCEL => Ok(()),
        IDOK => {
            let origin = ORIGIN.with(|slot| slot.borrow_mut().take()).ok_or(())?;
            Command::new(&app)
                .current_dir(folder)
                .env("CALENDAR_ORIGIN", origin)
                .spawn()
                .map(|_| ())
                .map_err(|_| ())
        }
        _ => Err(()),
    }
}

fn main() {
    if start_calendar().is_err() {
        unsafe {
            MessageBoxW(
                null_mut(),
                w!("달력을 시작할 수 없습니다. ZIP 파일의 압축을 모두 풀고 다시 실행하세요."),
                w!("둘이 쓰는 달력"),
                MB_OK | MB_ICONERROR,
            );
        }
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::canonical_origin;

    #[test]
    fn normalizes_https_dns_origin() {
        for (input, expected) in [
            ("HTTPS://Calendar.Example:443/", "https://calendar.example"),
            (
                "https://calendar.example:8443/",
                "https://calendar.example:8443",
            ),
            ("https://localhost", "https://localhost"),
        ] {
            assert_eq!(canonical_origin(input).as_deref(), Some(expected));
        }
    }

    #[test]
    fn rejects_invites_and_ambiguous_origins() {
        for input in [
            "",
            "http://calendar.example",
            " https://calendar.example",
            "https://calendar.example\r",
            "https://user@calendar.example",
            "https://calendar.example/#invite=123",
            "https://calendar.example/?code=1",
            "https://calendar.example/a",
            "https://calendar.example//",
            "https://calendar.example\\",
            "https://cal%65ndar.example",
            "https://달력.example",
            "https://calendar..example",
            "https://-calendar.example",
            "https://calendar.example:0",
            "https://calendar.example:65536",
            "https://calendar.example:",
            "https://127.0.0.1",
            "https://0x7f000001",
            "https://127.1",
            "https://2130706433",
        ] {
            assert_eq!(canonical_origin(input), None, "{input}");
        }
    }
}
