#![cfg_attr(not(test), windows_subsystem = "windows")]

use std::{
    cell::RefCell,
    env,
    fs::{self, File},
    io::{self, Read, Write},
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
    process::Command,
    ptr::{null, null_mut},
    slice,
};
use tempfile::NamedTempFile;
use url::{Host, Url};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{LocalFree, HWND, LPARAM, WPARAM},
        Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
        Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT,
        System::LibraryLoader::GetModuleHandleW,
        UI::{Controls::EM_LIMITTEXT, Input::KeyboardAndMouse::SetFocus, WindowsAndMessaging::*},
    },
};

const DIALOG: u16 = 101;
const ADDRESS: i32 = 1001;
const STATUS: i32 = 1002;
const FORGET: i32 = 1003;
const HELP: i32 = 1004;
// HTTPS scheme, 253-character DNS name, optional port and slash.
const MAX_ORIGIN_LEN: usize = 8 + 253 + 6 + 1;
const MAX_BLOB_LEN: usize = 16 * 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Open,
    Startup,
    Settings,
}

fn mode(arg: Option<&str>) -> Result<Mode, ()> {
    match arg {
        None => Ok(Mode::Open),
        Some("--startup") => Ok(Mode::Startup),
        Some("--settings") => Ok(Mode::Settings),
        _ => Err(()),
    }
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

fn protect(bytes: &[u8], decrypt: bool) -> io::Result<Vec<u8>> {
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    let succeeded = unsafe {
        if decrypt {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };
    if succeeded == 0 {
        return Err(io::Error::last_os_error());
    }
    if output.pbData.is_null() {
        return Ok(Vec::new());
    }
    unsafe {
        let result = slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData.cast());
        Ok(result)
    }
}

fn origin_path() -> Result<PathBuf, ()> {
    Ok(PathBuf::from(env::var_os("LOCALAPPDATA").ok_or(())?)
        .join("SharedCalendar")
        .join("Desktop")
        .join("origin.dpapi"))
}

fn check_file(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(info)
            if info.is_file() && info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0 =>
        {
            Ok(())
        }
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Unexpected address file",
        )),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn save_origin(path: &Path, origin: &str) -> io::Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Missing address directory"))?;
    let origin = canonical_origin(origin)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Invalid calendar address"))?;
    let protected = protect(origin.as_bytes(), false)?;
    fs::create_dir_all(dir)?;
    check_file(path)?;
    let mut file = NamedTempFile::new_in(dir)?;
    file.write_all(&protected)?;
    file.as_file().sync_all()?;
    file.persist(path)?;
    Ok(())
}

fn load_origin(path: &Path) -> Option<String> {
    check_file(path).ok()?;
    let mut encrypted = Vec::new();
    File::open(path)
        .ok()?
        .take(MAX_BLOB_LEN as u64 + 1)
        .read_to_end(&mut encrypted)
        .ok()?;
    if encrypted.is_empty() || encrypted.len() > MAX_BLOB_LEN {
        return None;
    }
    let plaintext = protect(&encrypted, true).ok()?;
    canonical_origin(std::str::from_utf8(&plaintext).ok()?)
}

fn forget_origin(path: &Path) -> io::Result<()> {
    check_file(path)?;
    match fs::remove_file(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

struct AddressDialog<'a> {
    path: &'a Path,
    settings: bool,
    entered: RefCell<Option<String>>,
}

unsafe extern "system" fn address_dialog(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> isize {
    match message {
        WM_INITDIALOG => {
            SetWindowLongPtrW(window, GWLP_USERDATA, lparam);
            SendDlgItemMessageW(window, ADDRESS, EM_LIMITTEXT, 4096, 0);
            let state = &*(lparam as *const AddressDialog<'_>);
            if state.settings {
                SetWindowTextW(window, w!("둘이 쓰는 달력 · 달력 주소 설정"));
                SetDlgItemTextW(window, IDOK, w!("저장"));
                SetDlgItemTextW(
                    window,
                    HELP,
                    w!("변경한 주소는 달력을 다시 열 때 적용됩니다."),
                );
                ShowWindow(GetDlgItem(window, FORGET), SW_SHOW);
            }
            1
        }
        WM_COMMAND if i32::from(wparam as u16) == IDOK => {
            let Some(state) =
                (GetWindowLongPtrW(window, GWLP_USERDATA) as *const AddressDialog<'_>).as_ref()
            else {
                return 0;
            };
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
                if save_origin(state.path, &origin).is_ok() {
                    *state.entered.borrow_mut() = Some(origin);
                    EndDialog(window, IDOK as isize);
                    return 1;
                }
                SetDlgItemTextW(window, STATUS, w!("주소를 저장할 수 없습니다. Windows 사용자 폴더에 저장할 수 있는지 확인하세요."));
            } else {
                SetDlgItemTextW(
                    window,
                    STATUS,
                    w!("소유자에게 받은 HTTPS 달력 주소를 다시 입력하세요."),
                );
            }
            SetFocus(GetDlgItem(window, ADDRESS));
            1
        }
        WM_COMMAND if i32::from(wparam as u16) == FORGET => {
            let Some(state) =
                (GetWindowLongPtrW(window, GWLP_USERDATA) as *const AddressDialog<'_>).as_ref()
            else {
                return 0;
            };
            if state.settings {
                SetDlgItemTextW(window, ADDRESS, w!(""));
                let status = if forget_origin(state.path).is_ok() {
                    w!("저장한 주소를 삭제했습니다.")
                } else {
                    w!("저장한 주소를 삭제할 수 없습니다.")
                };
                SetDlgItemTextW(window, STATUS, status);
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

fn prompt(path: &Path, settings: bool) -> Result<Option<String>, ()> {
    let state = AddressDialog {
        path,
        settings,
        entered: RefCell::new(None),
    };
    let result = unsafe {
        DialogBoxParamW(
            GetModuleHandleW(std::ptr::null()),
            usize::from(DIALOG) as *const u16,
            null_mut(),
            Some(address_dialog),
            (&state as *const AddressDialog<'_>) as LPARAM,
        )
    };
    match result as i32 {
        IDCANCEL => Ok(None),
        IDOK => Ok(state.entered.into_inner()),
        _ => Err(()),
    }
}

fn start_calendar(mode: Mode) -> Result<(), ()> {
    let path = origin_path()?;
    if mode == Mode::Settings {
        return prompt(&path, true).map(|_| ());
    }
    let origin = match load_origin(&path) {
        Some(saved) => saved,
        None if mode == Mode::Startup => return Ok(()),
        None => match prompt(&path, false)? {
            Some(entered) => entered,
            None => return Ok(()),
        },
    };
    let launcher = env::current_exe().map_err(|_| ())?;
    let folder = launcher.parent().ok_or(())?;
    Command::new(folder.join("SharedCalendar.Desktop.exe"))
        .current_dir(folder)
        .env("CALENDAR_ORIGIN", origin)
        .spawn()
        .map(|_| ())
        .map_err(|_| ())
}

fn main() {
    let mut args = env::args().skip(1);
    let mode = mode(args.next().as_deref())
        .ok()
        .filter(|_| args.next().is_none());
    if mode.map_or(Err(()), start_calendar).is_err() {
        if mode == Some(Mode::Startup) {
            std::process::exit(1);
        }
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
    use super::*;

    #[test]
    fn remembers_replaces_and_forgets_the_protected_address() {
        let temp = tempfile::tempdir().unwrap();
        let record = temp.path().join("new").join("origin.dpapi");
        assert_eq!(load_origin(&record), None);
        forget_origin(&record).unwrap();

        let first = "https://private-calendar.example";
        save_origin(&record, first).unwrap();
        let encrypted = fs::read(&record).unwrap();
        assert!(!encrypted
            .windows(first.len())
            .any(|part| part == first.as_bytes()));
        let wide: Vec<_> = first.encode_utf16().flat_map(u16::to_le_bytes).collect();
        assert!(!encrypted.windows(wide.len()).any(|part| part == wide));
        assert_eq!(load_origin(&record).as_deref(), Some(first));

        assert!(save_origin(&record, "https://private-calendar.example/?token=fixture").is_err());
        assert_eq!(fs::read(&record).unwrap(), encrypted);
        save_origin(&record, "HTTPS://SECOND.EXAMPLE:8443/").unwrap();
        assert_eq!(
            load_origin(&record).as_deref(),
            Some("https://second.example:8443")
        );

        forget_origin(&record).unwrap();
        assert!(!record.exists());
    }

    #[test]
    fn rejects_unreadable_and_non_origin_records() {
        let temp = tempfile::tempdir().unwrap();
        let record = temp.path().join("origin.dpapi");
        for data in [
            b"invalid DPAPI record".to_vec(),
            protect(b"https://calendar.example/#invite=fixture", false).unwrap(),
            vec![0; MAX_BLOB_LEN + 1],
        ] {
            fs::write(&record, data).unwrap();
            assert_eq!(load_origin(&record), None);
        }
        save_origin(&record, "https://calendar.example").unwrap();
        assert_eq!(
            load_origin(&record).as_deref(),
            Some("https://calendar.example")
        );
    }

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
