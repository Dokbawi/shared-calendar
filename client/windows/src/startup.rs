use std::{env, io, os::windows::ffi::OsStrExt, path::PathBuf, process::Command, ptr::null_mut};
use windows_sys::core::{w, PCWSTR};
use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
use windows_sys::Win32::System::Registry::*;

const RUN: PCWSTR = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
const NAME: PCWSTR = w!("SharedCalendar");

// The running image can be a downloaded update. Always start through the installed launcher.
pub struct Startup(PathBuf);

impl Startup {
    pub fn installed() -> Option<Self> {
        let path = PathBuf::from(env::var_os("LOCALAPPDATA")?)
            .join(r"Programs\SharedCalendar\app\CalendarStart.exe");
        (path.is_absolute() && path.is_file()).then_some(Self(path))
    }

    fn command(&self) -> Vec<u16> {
        let mut cmd = vec![b'"' as u16];
        cmd.extend(self.0.as_os_str().encode_wide());
        cmd.extend("\" --startup\0".encode_utf16());
        cmd
    }

    pub fn enabled(&self) -> io::Result<bool> {
        let mut value = [0u16; 261];
        let mut size = std::mem::size_of_val(&value) as u32;
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                RUN,
                NAME,
                RRF_RT_REG_SZ,
                null_mut(),
                value.as_mut_ptr().cast(),
                &mut size,
            )
        };
        match status {
            ERROR_FILE_NOT_FOUND => Ok(false),
            ERROR_SUCCESS if value.get(..size as usize / 2) == Some(self.command().as_slice()) => {
                Ok(true)
            }
            ERROR_SUCCESS => Err(io::ErrorKind::AlreadyExists.into()),
            _ => Err(io::Error::from_raw_os_error(status as i32)),
        }
    }

    pub fn toggle(&self) -> io::Result<()> {
        let status = if self.enabled()? {
            unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, RUN, NAME) }
        } else {
            let cmd = self.command();
            if cmd.len() > 261 {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            unsafe {
                RegSetKeyValueW(
                    HKEY_CURRENT_USER,
                    RUN,
                    NAME,
                    REG_SZ,
                    cmd.as_ptr().cast(),
                    (cmd.len() * 2) as u32,
                )
            }
        };
        if status == ERROR_SUCCESS {
            Ok(())
        } else {
            Err(io::Error::from_raw_os_error(status as i32))
        }
    }

    pub fn settings(&self) -> io::Result<()> {
        Command::new(&self.0).arg("--settings").spawn().map(|_| ())
    }
}
