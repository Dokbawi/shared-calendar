//! Compatibility with the 0.3 launcher and its signed, per-origin update store.
use crate::{wide, Handle, Options, Result, CHILD, VERSION};
use base64::{engine::general_purpose::STANDARD, Engine};
use p256::{
    ecdsa::{signature::Verifier, Signature, VerifyingKey},
    pkcs8::DecodePublicKey,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{self, Cursor, Read, Write},
    os::windows::{ffi::OsStrExt, fs::MetadataExt, io::AsRawHandle},
    path::{Path, PathBuf},
    process::{Child, Command},
    ptr::null_mut,
};
use tempfile::{NamedTempFile, TempDir};
use windows_sys::Win32::{
    Foundation::*,
    Storage::FileSystem::*,
    System::{Com::CoCreateGuid, Threading::*},
};

const EXE: &str = "SharedCalendar.Desktop.exe";
const LOADER: &str = "runtimes/win-x64/native/WebView2Loader.dll";
const COMPAT: [&str; 9] = [
    EXE,
    LOADER,
    "SharedCalendar.Desktop.dll",
    "SharedCalendar.Desktop.deps.json",
    "SharedCalendar.Desktop.runtimeconfig.json",
    "Microsoft.Web.WebView2.Core.dll",
    "Microsoft.Web.WebView2.WinForms.dll",
    "runtimes/win-x86/native/WebView2Loader.dll",
    "runtimes/win-arm64/native/WebView2Loader.dll",
];
const MAX: usize = 8 * 1024 * 1024;
const MAX_TEXT: usize = MAX.div_ceil(3) * 4 + 4096;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", deny_unknown_fields)]
struct Envelope {
    #[serde(alias = "payload")]
    payload: String,
    #[serde(alias = "signature")]
    signature: String,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", deny_unknown_fields)]
struct Bundle {
    release: Envelope,
    package: String,
}

#[derive(Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Release {
    version: String,
    size: usize,
    sha256: String,
}

fn version(s: &str) -> Result<[u16; 3]> {
    let mut parts = s.split('.');
    let mut result = [0u16; 3];
    for n in &mut result {
        let part = parts.next().ok_or("short version")?;
        *n = part.parse()?;
        if *n == u16::MAX || n.to_string() != part {
            return Err("invalid version".into());
        }
    }
    if parts.next().is_some() {
        return Err("long version".into());
    }
    Ok(result)
}

fn verify(key: &[u8], message: &Envelope) -> Result<Release> {
    if message.payload.len() > 1024 || message.signature.len() != 88 {
        return Err("invalid envelope".into());
    }
    let payload = STANDARD.decode(&message.payload)?;
    let signature = Signature::from_slice(&STANDARD.decode(&message.signature)?)
        .map_err(|_| "bad signature format")?;
    VerifyingKey::from_public_key_der(key)
        .map_err(|_| "bad key")?
        .verify(&payload, &signature)
        .map_err(|_| "untrusted signature")?;
    let release: Release = serde_json::from_slice(&payload)?;
    version(&release.version)?;
    if !(1..=MAX).contains(&release.size)
        || release.sha256.len() != 64
        || !release
            .sha256
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    {
        return Err("invalid package metadata".into());
    }
    Ok(release)
}

fn regular(path: &Path) -> Result<()> {
    if fs::symlink_metadata(path)?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err("redirected update path".into());
    }
    Ok(())
}

fn directory(options: &Options) -> Result<PathBuf> {
    let updates = options.data.join("Updates");
    fs::create_dir_all(&updates)?;
    regular(&updates)?;
    let root = updates.join(&options.scope);
    fs::create_dir_all(&root)?;
    regular(&root)?;
    Ok(root)
}

fn atomic(path: &Path, data: &[u8]) -> Result<()> {
    let mut tmp = NamedTempFile::new_in(path.parent().unwrap())?;
    tmp.write_all(data)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    Ok(())
}

fn read(path: &Path, max: usize) -> Result<Vec<u8>> {
    regular(path)?;
    let mut bytes = Vec::new();
    File::open(path)?
        .take(max as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > max {
        return Err("oversized update record".into());
    }
    Ok(bytes)
}

fn archive(bundle: &Bundle, release: &Release) -> Result<Vec<u8>> {
    let bytes = STANDARD.decode(&bundle.package)?;
    if bytes.len() != release.size || format!("{:x}", Sha256::digest(&bytes)) != release.sha256 {
        return Err("package mismatch".into());
    }
    Ok(bytes)
}

fn check_exe(path: &Path, expected: [u16; 3]) -> Result<()> {
    let path: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    if path.len() > 260 {
        return Err("update path too long".into());
    }
    // Read version resources without loading executable code.
    unsafe {
        let size = GetFileVersionInfoSizeW(path.as_ptr(), null_mut());
        if size == 0 || size > 1024 * 1024 {
            return Err("missing version".into());
        }
        let mut buf = vec![0u8; size as usize];
        let mut info = null_mut();
        let mut len = 0;
        if GetFileVersionInfoW(path.as_ptr(), 0, size, buf.as_mut_ptr().cast()) == 0
            || VerQueryValueW(
                buf.as_ptr().cast(),
                wide("\\").as_ptr(),
                &mut info,
                &mut len,
            ) == 0
            || info.is_null()
            || (len as usize) < size_of::<VS_FIXEDFILEINFO>()
        {
            return Err("invalid version resource".into());
        }
        let v = info.cast::<VS_FIXEDFILEINFO>().read_unaligned();
        if v.dwSignature != 0xfeef04bd
            || v.dwFileVersionMS != ((expected[0] as u32) << 16 | expected[1] as u32)
            || v.dwFileVersionLS != (expected[2] as u32) << 16
        {
            return Err("wrong executable version".into());
        }
    }
    Ok(())
}

fn extract(root: &Path, bytes: Vec<u8>, release: &Release) -> Result<TempDir> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes))?;
    if zip.len() != COMPAT.len() {
        return Err("unexpected archive".into());
    }
    let runtime = tempfile::Builder::new()
        .prefix("r-")
        .rand_bytes(16)
        .tempdir_in(root)?;
    let mut remaining = COMPAT.to_vec();
    let mut budget = 64u64 * 1024 * 1024;
    for i in 0..zip.len() {
        let mut file = zip.by_index(i)?;
        let index = remaining
            .iter()
            .position(|p| p.as_bytes() == file.name_raw())
            .ok_or("unknown or duplicate file")?;
        let name = remaining.swap_remove(index);
        if !file.is_file()
            || file.is_symlink()
            || file.encrypted()
            || file.size() == 0
            || file.size() > budget
        {
            return Err("invalid archive entry".into());
        }
        budget -= file.size();
        // 0.3 requires nine entries. Rust runs only these two signed files.
        if name != EXE && name != LOADER {
            continue;
        }
        let path = runtime.path().join(name);
        fs::create_dir_all(path.parent().unwrap())?;
        let size = file.size();
        if io::copy(
            &mut file.by_ref().take(size + 1),
            &mut File::create_new(&path)?,
        )? != size
        {
            return Err("incorrect entry size".into());
        }
    }
    check_exe(&runtime.path().join(EXE), version(&release.version)?)?;
    Ok(runtime)
}

#[derive(Deserialize)]
struct Request {
    #[serde(rename = "type")]
    kind: String,
    id: String,
    action: String,
    release: Envelope,
    package: Option<String>,
}

pub fn handle(options: &Options, request: &str) -> (String, bool) {
    if request.len() > MAX_TEXT {
        return ("{}".into(), false);
    }
    let Ok(req) = serde_json::from_str::<Request>(request) else {
        return ("{}".into(), false);
    };
    if req.kind != "calendar-desktop" || req.id.is_empty() || req.id.len() > 128 {
        return ("{}".into(), false);
    }
    let mut response =
        json!({"type":"calendar-desktop","id":req.id,"ok":false,"version":null,"blocked":false});
    let result = (|| -> Result<bool> {
        let key = options.key.as_ref().ok_or("no key")?;
        let release = verify(key, &req.release)?;
        if version(&release.version)? <= version(VERSION)? {
            return if req.action == "check" {
                Ok(false)
            } else {
                Err("stale update".into())
            };
        }
        let root = directory(options)?;
        let stage = root.join("staged.json");
        response["version"] = json!(release.version);
        response["blocked"] = json!(root.join(format!("failed-{}", release.version)).exists());
        match req.action.as_str() {
            "check" => Ok(false),
            "stage" => {
                let bundle = Bundle {
                    release: req.release,
                    package: req.package.ok_or("missing file")?,
                };
                extract(&root, archive(&bundle, &release)?, &release)?;
                atomic(&stage, &serde_json::to_vec(&bundle)?)?;
                Ok(false)
            }
            "apply" => {
                let stored: Bundle = serde_json::from_slice(&read(&stage, MAX_TEXT)?)?;
                if verify(key, &stored.release)? != release {
                    return Err("stale staging".into());
                }
                archive(&stored, &release)?;
                atomic(&root.join("pending.txt"), release.sha256.as_bytes())?;
                Ok(true)
            }
            _ => Err("invalid action".into()),
        }
    })();
    response["ok"] = json!(result.is_ok());
    (response.to_string(), result.unwrap_or(false))
}

struct Running {
    process: Child,
    ready: Handle,
    _runtime: Option<TempDir>,
}

fn start(options: &Options, runtime: Option<TempDir>) -> Result<Running> {
    let mut guid = windows_sys::core::GUID::from_u128(0);
    if unsafe { CoCreateGuid(&mut guid) } != 0 {
        return Err("event id".into());
    }
    let token = format!(
        "{:08x}{:04x}{:04x}{:016x}",
        guid.data1,
        guid.data2,
        guid.data3,
        u64::from_be_bytes(guid.data4)
    );
    let name = wide(&options.event_name(&token));
    let ready = Handle::own(unsafe { CreateEventW(std::ptr::null(), 1, 0, name.as_ptr()) })?;
    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        return Err("event already exists".into());
    }
    let exe = match &runtime {
        Some(t) => t.path().join(EXE),
        None => std::env::current_exe()?,
    };
    let process = Command::new(&exe)
        .args([CHILD, &token])
        .current_dir(exe.parent().unwrap())
        .spawn()?;
    Ok(Running {
        process,
        ready,
        _runtime: runtime,
    })
}

fn installed(
    options: &Options,
    root: &Path,
    file: &str,
    minimum: &str,
) -> Result<(Release, TempDir, Vec<u8>)> {
    let raw = read(&root.join(file), MAX_TEXT)?;
    let bundle: Bundle = serde_json::from_slice(&raw)?;
    let release = verify(options.key.as_ref().unwrap(), &bundle.release)?;
    if version(&release.version)? <= version(minimum)? {
        return Err("not newer".into());
    }
    let runtime = extract(root, archive(&bundle, &release)?, &release)?;
    Ok((release, runtime, raw))
}

fn trial(options: &Options, root: &Path, current: &str, expected: &[u8]) -> Result<Running> {
    let (release, runtime, raw) = installed(options, root, "staged.json", current)?;
    if expected != release.sha256.as_bytes() {
        return Err("unexpected pending package".into());
    }
    let block = root.join(format!("failed-{}", release.version));
    atomic(&block, &[])?;
    let mut app = start(options, Some(runtime))?;
    let handles = [app.ready.0, app.process.as_raw_handle()];
    let ready = unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, 60000) };
    if ready != WAIT_OBJECT_0 {
        let _ = app.process.kill();
        app.process.wait()?;
        return Err("startup failed".into());
    }
    unsafe {
        WaitForSingleObject(handles[1], 2000);
    }
    if app
        .process
        .try_wait()?
        .is_some_and(|status| !status.success())
    {
        return Err("startup crash".into());
    }
    if let Err(error) = atomic(&root.join("active.json"), &raw) {
        // An uncommitted trial must release the shared WebView2 profile before fallback.
        let _ = app.process.kill();
        app.process.wait()?;
        return Err(error);
    }
    let _ = fs::remove_file(block);
    Ok(app)
}

pub fn launch(options: &Options) -> Result<()> {
    let Ok(root) = directory(options) else {
        start(options, None)?.process.wait()?;
        return Ok(());
    };
    let pending = root.join("pending.txt");
    loop {
        let active = installed(options, &root, "active.json", VERSION).ok();
        let current = active.as_ref().map_or(VERSION, |(r, _, _)| &r.version);
        let mut accepted = None;
        let mut consumed = true;
        if pending.exists() {
            let expected = read(&pending, 64);
            consumed = fs::remove_file(&pending).is_ok();
            if let (true, Ok(bytes)) = (consumed, expected) {
                accepted = trial(options, &root, current, &bytes).ok();
            }
        }
        if let Some(mut trial) = accepted {
            trial.process.wait()?;
        } else {
            let mut fallback = true;
            if let Some((_, runtime, _)) = active {
                if let Ok(mut app) = start(options, Some(runtime)) {
                    let status = app.process.wait()?;
                    fallback = !status.success()
                        && unsafe { WaitForSingleObject(app.ready.0, 0) } != WAIT_OBJECT_0;
                }
            }
            if fallback && !start(options, None)?.process.wait()?.success() {
                return Err("startup failed".into());
            }
        }
        if !consumed || !pending.exists() {
            return Ok(());
        }
    }
}
