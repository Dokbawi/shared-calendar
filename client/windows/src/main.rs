#![cfg_attr(not(test), windows_subsystem = "windows")]

mod browser;
mod calendar_task;
mod export;
mod protected;
mod shell;
mod startup;
mod updates;

use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};
use std::{
    env, io,
    path::PathBuf,
    ptr::{null, null_mut},
};
use url::Url;
use windows_sys::Win32::{
    Foundation::*,
    Security::{Authorization::ConvertSidToStringSidW, *},
    System::{Com::*, Threading::*},
    UI::WindowsAndMessaging::*,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const CHILD: &str = "--desktop-update-window";
const VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Clone)]
pub struct Options {
    pub origin: String,
    pub profile: PathBuf,
    pub data: PathBuf,
    pub ready_event: Option<String>,
    pub preview: Option<PathBuf>,
    pub key: Option<Vec<u8>>,
    instance: String,
    scope: String,
}

fn server(input: &str) -> Result<(String, String)> {
    let input = input.trim();
    let tail = input.get(8..).ok_or("invalid address")?;
    if !input[..8].eq_ignore_ascii_case("https://")
        || tail
            .strip_suffix('/')
            .unwrap_or(tail)
            .contains(['/', '\\', '@', '?', '#'])
        || input.chars().any(char::is_control)
    {
        return Err("invalid address".into());
    }
    let url = Url::parse(input)?;
    let host = url.host_str().ok_or("missing host")?;
    let port = url.port_or_known_default().ok_or("missing port")?;
    if port == 0 {
        return Err("invalid port".into());
    }
    Ok((
        url.origin().ascii_serialization(),
        format!("{}:{port}", host.trim_matches(['[', ']'])),
    ))
}

impl Options {
    fn load() -> Result<Self> {
        let mut data = PathBuf::from(env::var_os("LOCALAPPDATA").ok_or("missing local profile")?)
            .join("SharedCalendar")
            .join("Desktop");
        let setting = env::var("CALENDAR_ORIGIN").unwrap_or_default();
        let mut instance = format!(r"Local\SharedCalendar.Desktop.{}", user_sid()?);
        let (origin, profile_name, key, scope, preview) = if setting.trim().is_empty() {
            instance.push_str(".RustPreview");
            data.push("Preview");
            let www = env::current_exe()?.parent().unwrap().join("www");
            if !www.join("preview/index.html").is_file() {
                return Err("use Start-Calendar.cmd".into());
            }
            (
                "https://preview.example".to_owned(),
                "Preview".to_owned(),
                None,
                String::new(),
                Some(www),
            )
        } else {
            let (origin, host) = server(&setting)?;
            let key = option_env!("CALENDAR_UPDATE_PUBLIC_KEY")
                .map(|s| STANDARD.decode(s))
                .transpose()?;
            let profile = format!("{:X}", Sha256::digest(host.as_bytes()));
            let scope = format!(
                "{:X}",
                Sha256::new()
                    .chain_update(key.as_deref().unwrap_or_default())
                    .chain_update(host.as_bytes())
                    .finalize()
            )[..32]
                .to_owned();
            (origin, profile, key, scope, None)
        };
        let profile = data.join("WebView2").join(profile_name);
        Ok(Self {
            origin,
            profile,
            data,
            key,
            preview,
            instance,
            scope,
            ready_event: None,
        })
    }

    fn event_name(&self, token: &str) -> String {
        format!("{}.Ready.{}.{token}", self.instance, self.scope)
    }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

struct Handle(HANDLE);
impl Handle {
    fn own(h: HANDLE) -> Result<Self> {
        if h.is_null() {
            Err(io::Error::last_os_error().into())
        } else {
            Ok(Self(h))
        }
    }
    fn event(name: &str, manual: bool) -> Result<Self> {
        Self::own(unsafe { CreateEventW(null(), manual.into(), 0, wide(name).as_ptr()) })
    }
}
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

// Keep the same per-session SID namespace as the signed 0.3 launcher.
fn user_sid() -> Result<String> {
    unsafe {
        let mut token = null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(io::Error::last_os_error().into());
        }
        let token = Handle::own(token)?;
        let mut size = 0;
        GetTokenInformation(token.0, TokenUser, null_mut(), 0, &mut size);
        let mut buffer = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
        if GetTokenInformation(
            token.0,
            TokenUser,
            buffer.as_mut_ptr().cast(),
            size,
            &mut size,
        ) == 0
        {
            return Err(io::Error::last_os_error().into());
        }
        let mut text = null_mut();
        let sid = (*buffer.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        if ConvertSidToStringSidW(sid, &mut text) == 0 {
            return Err(io::Error::last_os_error().into());
        }
        let mut n = 0;
        while *text.add(n) != 0 {
            n += 1;
        }
        let name = String::from_utf16_lossy(std::slice::from_raw_parts(text, n));
        LocalFree(text.cast());
        Ok(name)
    }
}

pub fn signal_ready(options: &Options) {
    if let Some(name) = &options.ready_event {
        unsafe {
            if let Ok(event) = Handle::own(OpenEventW(EVENT_MODIFY_STATE, 0, wide(name).as_ptr())) {
                SetEvent(event.0);
            }
        }
    }
}

struct Instance(Handle);
impl Instance {
    fn acquire(name: &str, show: &Handle) -> Result<Option<Self>> {
        let handle = Handle::own(unsafe { CreateMutexW(null(), 0, wide(name).as_ptr()) })?;
        match unsafe { WaitForSingleObject(handle.0, 0) } {
            WAIT_OBJECT_0 | WAIT_ABANDONED => Ok(Some(Self(handle))),
            WAIT_TIMEOUT => {
                unsafe {
                    SetEvent(show.0);
                }
                Ok(None)
            }
            _ => Err(io::Error::last_os_error().into()),
        }
    }
}
impl Drop for Instance {
    fn drop(&mut self) {
        unsafe {
            ReleaseMutex(self.0 .0);
        }
    }
}

fn run() -> Result<()> {
    let mut options = Options::load()?;
    let show_name = format!("{}.Show", options.instance);
    let show = Handle::event(&show_name, false)?;
    let args: Vec<_> = env::args().skip(1).collect();
    if let [flag, token] = args.as_slice() {
        if flag != CHILD
            || token.len() != 32
            || !token.bytes().all(|b| b.is_ascii_hexdigit())
            || options.key.is_none()
        {
            return Err("invalid launch".into());
        }
        let name = options.event_name(token);
        let _ready =
            Handle::own(unsafe { OpenEventW(EVENT_MODIFY_STATE, 0, wide(&name).as_ptr()) })?;
        options.ready_event = Some(name);
    } else if !args.is_empty() {
        return Err("invalid arguments".into());
    } else if options.key.is_some() {
        let Some(_launcher) = Instance::acquire(&format!("{}.Launcher", options.instance), &show)?
        else {
            return Ok(());
        };
        if Instance::acquire(&options.instance, &show)?.is_none() {
            return Ok(());
        }
        return updates::launch(&options);
    }
    let Some(_instance) = Instance::acquire(&options.instance, &show)? else {
        return Ok(());
    };
    // Only the visible process listens. It exits with the window, no polling timer.
    std::thread::spawn(move || unsafe {
        let Ok(event) = Handle::event(&show_name, false) else {
            return;
        };
        while WaitForSingleObject(event.0, INFINITE) == WAIT_OBJECT_0 {
            let class = wide("SharedCalendarRustWindow");
            let mut window = null_mut();
            loop {
                window = FindWindowExW(null_mut(), window, class.as_ptr(), null());
                if window.is_null() {
                    break;
                }
                let mut pid = 0;
                GetWindowThreadProcessId(window, &mut pid);
                if pid == std::process::id() {
                    PostMessageW(window, WM_APP + 12, 0, 0);
                    break;
                }
            }
        }
    });
    if unsafe { CoInitializeEx(null(), COINIT_APARTMENTTHREADED as u32) } < 0 {
        return Err("COM startup".into());
    }
    let result = shell::run(options);
    unsafe {
        CoUninitialize();
    }
    Ok(result?)
}

fn main() {
    if let Err(error) = run() {
        eprintln!("Calendar startup: {error}");
        if env::args_os().len() == 1 {
            unsafe {
                MessageBoxW(null_mut(), wide("달력을 시작할 수 없습니다. 설치 폴더와 서버 주소를 확인한 후 Start-Calendar.cmd를 실행해 주세요.").as_ptr(), wide("둘이 쓰는 달력").as_ptr(), MB_OK | MB_ICONERROR);
            }
        }
        std::process::exit(1);
    }
}
