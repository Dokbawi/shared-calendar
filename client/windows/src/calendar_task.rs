use crate::Options;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    env,
    fs::{self, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    os::windows::{fs::OpenOptionsExt, process::CommandExt},
    path::PathBuf,
    process::{ChildStdin, ChildStdout, Command, Stdio},
    sync::mpsc,
    time::Duration,
};
use windows_sys::Win32::{
    System::SystemInformation::GetSystemTime,
    UI::WindowsAndMessaging::{
        MessageBoxW, IDYES, MB_DEFBUTTON2, MB_ICONQUESTION, MB_SETFOREGROUND, MB_YESNO,
    },
};

type Result<T> = std::result::Result<T, &'static str>;
const MAX_BYTES: usize = 256 * 1024;
const MAX_ROWS: usize = 1500;
// Only run the vendor-signed builds checked for the read protocol.
const HELPER_SHA256: &[&str] = &[
    "015E52A1DD9AD02507854970E877E40B2ABB9E74C6254C4091C08499454A5DFE", // 3.34.328.9898
    "A2AE9430709CB25BE368BB2F953CB88DB3869855B74E4EB729205B774B50565A", // 3.34.332.9966
];

pub fn request_id<'a>(origin: &str, uri: &'a str) -> Option<&'a str> {
    let id = uri
        .strip_prefix(origin)?
        .strip_prefix("/__calendar-task-import/")?;
    (id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        }))
    .then_some(id)
}

pub fn failure(id: &str, error: &str) -> String {
    json!({"type":"calendar-import","id":id,"ok":false,"error":error}).to_string()
}

fn year() -> u16 {
    let mut utc = windows_sys::Win32::Foundation::SYSTEMTIME::default();
    unsafe { GetSystemTime(&mut utc) };
    utc.wYear + u16::from(utc.wMonth == 12 && utc.wDay == 31 && utc.wHour >= 15)
}

fn approve(options: &Options) -> bool {
    if options.scope.is_empty() || options.preview.is_some() {
        return false;
    }
    let file = options.data.join("CalendarTask.access");
    if fs::read_to_string(&file).is_ok_and(|s| s == options.scope) {
        return true;
    }
    let message: Vec<u16> = format!(
        "이 PC에서 올해 일정 동기화를 허용할까요?\n\n대상 서버  {}\n\n버튼을 누르면 CalendarTask의 올해 날짜 칸을 읽어 이 서버의 두 사람에게 바로 공유합니다. 신뢰하는 서버인지 확인하세요. 원본은 변경하지 않습니다.\0",
        options.origin
    ).encode_utf16().collect();
    // Run outside the WebView2 callback. Deny by default and remember only this server's scope.
    let yes = unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            message.as_ptr(),
            windows_sys::w!("둘이 쓰는 달력 · CalendarTask 연결"),
            MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON2 | MB_SETFOREGROUND,
        )
    };
    if yes != IDYES {
        return false;
    }
    if let Ok(mut tmp) = tempfile::NamedTempFile::new_in(&options.data) {
        if tmp.write_all(options.scope.as_bytes()).is_ok() {
            let _ = tmp.persist(file);
        }
    }
    true
}

pub fn read_year(options: &Options, id: &str) -> String {
    let target = year();
    if !approve(options) {
        return failure(id, "cancelled");
    }
    match query(target) {
        Ok(text) if year() == target => {
            json!({"type":"calendar-import","id":id,"ok":true,"year":target,"text":text})
                .to_string()
        }
        Ok(_) => failure(id, "changed"),
        Err(code) => failure(id, code),
    }
}

const TOKEN_ENV: &str = "DESKTOPCAL_AIMCP_TOKEN";

fn config_path() -> Result<PathBuf> {
    Ok(PathBuf::from(env::var_os("LOCALAPPDATA").ok_or("config")?)
        .join("SharedCalendar/Desktop/CalendarTask.config.dpapi"))
}

// Only the token is consumed. The clipboard cannot choose an executable or arguments.
fn token(bytes: &[u8]) -> Result<String> {
    let data: Value = serde_json::from_slice(bytes).map_err(|_| "config")?;
    let value = data["mcpServers"]["CalendarTask"]["env"][TOKEN_ENV]
        .as_str()
        .ok_or("config")?;
    if !(16..=512).contains(&value.len()) || !value.bytes().all(|b| b.is_ascii_graphic()) {
        return Err("config");
    }
    Ok(value.to_owned())
}

fn credential() -> Result<String> {
    let path = config_path()?;
    let mut cipher = Vec::new();
    fs::File::open(path)
        .and_then(|f| f.take(65536).read_to_end(&mut cipher))
        .map_err(|_| "config")?;
    token(&crate::protected::protect(&cipher, true).map_err(|_| "config")?)
}

fn save_clipboard(hwnd: windows_sys::Win32::Foundation::HWND) -> Result<()> {
    use windows_sys::Win32::System::{DataExchange::*, Memory::*};
    let raw = unsafe {
        if OpenClipboard(hwnd) == 0 {
            return Err("config");
        }
        let result = (|| {
            let handle = GetClipboardData(13); // CF_UNICODETEXT
            if handle.is_null() {
                return Err("config");
            }
            let size = GlobalSize(handle);
            if !(2..=65536).contains(&size) {
                return Err("config");
            }
            let ptr = GlobalLock(handle) as *const u16;
            if ptr.is_null() {
                return Err("config");
            }
            let units = std::slice::from_raw_parts(ptr, size / 2);
            let end = units.iter().position(|&c| c == 0).unwrap_or(units.len());
            let text = String::from_utf16(&units[..end]);
            GlobalUnlock(handle);
            text.map_err(|_| "config")
        })();
        CloseClipboard();
        result?
    };
    let value = token(raw.as_bytes())?;
    let approved = json!({"mcpServers":{"CalendarTask":{"env":{(TOKEN_ENV):value}}}});
    let protected =
        crate::protected::protect(approved.to_string().as_bytes(), false).map_err(|_| "config")?;
    let path = config_path()?;
    let mut tmp =
        tempfile::NamedTempFile::new_in(path.parent().ok_or("config")?).map_err(|_| "config")?;
    tmp.write_all(&protected)
        .and_then(|_| tmp.as_file().sync_all())
        .map_err(|_| "config")?;
    tmp.persist(path).map_err(|_| "config")?;
    Ok(())
}

pub fn configure(hwnd: windows_sys::Win32::Foundation::HWND) {
    use windows_sys::{w, Win32::UI::WindowsAndMessaging::*};
    unsafe {
        let title = w!("둘이 쓰는 달력 · CalendarTask 연결");
        let choice=MessageBoxW(hwnd,w!("CalendarTask의 AI 작업 플랫폼에서 ‘설정 복사’를 누르세요.\n\n예   클립보드의 연결 키를 이 Windows 계정으로 보호해 저장\n아니요   이 PC에서 연결 키와 서버 동의 삭제\n취소   변경 없이 닫기\n\n설정에 포함된 키는 다른 사람에게 보내지 마세요."),title,MB_YESNOCANCEL|MB_DEFBUTTON3|MB_ICONQUESTION);
        let message = match choice {
            IDYES if save_clipboard(hwnd).is_ok() => {
                w!("연결 키를 저장했습니다. Windows 클립보드 기록에서도 복사한 설정을 삭제하세요.")
            }
            IDYES => w!("연결 설정을 확인하지 못했습니다. CalendarTask에서 다시 복사하세요."),
            IDNO => {
                let Ok(path) = config_path() else {
                    return;
                };
                let mut ok = true;
                for p in [path.with_file_name("CalendarTask.access"), path] {
                    if fs::remove_file(p).is_err_and(|e| e.kind() != std::io::ErrorKind::NotFound) {
                        ok = false;
                    }
                }
                if ok {
                    w!("이 PC의 연결을 해제했습니다. CalendarTask 자체의 접근 설정은 별도로 관리하세요.")
                } else {
                    w!("저장 정보를 모두 삭제하지 못했습니다. 다시 시도하세요.")
                }
            }
            _ => return,
        };
        MessageBoxW(hwnd, message, title, MB_OK);
    }
}

// CalendarTask's Korean text export flattens color markup and appends the
// localized completion label. Keep the exact title used by the existing ledger.
fn export_title(line: &Value) -> Result<String> {
    let raw = line["text"].as_str().ok_or("format")?;
    let done = line["done"].as_bool().ok_or("format")?;
    let mut rest = if done {
        raw.strip_prefix("[+]").unwrap_or(raw)
    } else {
        raw
    };
    let mut plain = String::new();
    const PREFIX: &str = "<font color=\"#";
    while let Some((before, tag)) = rest.split_once(PREFIX) {
        plain.push_str(before);
        let Some(hex) = tag
            .get(..6)
            .filter(|s| s.bytes().all(|b| b.is_ascii_hexdigit()))
        else {
            plain.push_str(PREFIX);
            rest = tag;
            continue;
        };
        let Some((inner, after)) = tag[hex.len()..]
            .strip_prefix("\">")
            .and_then(|s| s.split_once("</font>"))
        else {
            plain.push_str(PREFIX);
            rest = tag;
            continue;
        };
        plain.push_str(inner);
        rest = after;
    }
    plain.push_str(rest);
    if plain.trim().is_empty() || plain.contains(['\n', '\r', '\0', '\u{fffd}']) {
        return Err("format");
    }
    if done {
        plain.push_str("(완료)");
    }
    Ok(plain)
}

fn verified_helper() -> Result<(Command, fs::File)> {
    let dir = PathBuf::from(env::var_os("APPDATA").ok_or("unavailable")?)
        .join("CalendarTask/app/dkappaimcp");
    let path = dir.join("desktopcal-mcp.exe");
    if !path.is_absolute() {
        return Err("unavailable");
    }
    let mut file = OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&path)
        .map_err(|_| "unavailable")?;
    if file.metadata().map_err(|_| "unavailable")?.len() > 1024 * 1024 {
        return Err("unsupported");
    }
    let mut hasher = Sha256::new();
    std::io::copy(&mut Read::by_ref(&mut file).take(1024 * 1024), &mut hasher)
        .map_err(|_| "unavailable")?;
    if !HELPER_SHA256.contains(&format!("{:X}", hasher.finalize()).as_str()) {
        return Err("unsupported");
    }
    let mut command = Command::new(&path);
    command
        .creation_flags(0x08000000)
        .current_dir(dir)
        .env_remove("CALENDAR_ORIGIN")
        .env_remove(TOKEN_ENV)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // Keep the verified executable locked against replacement while it runs.
    Ok((command, file))
}

fn query(target: u16) -> Result<String> {
    let (mut command, _verified_file) = verified_helper()?;
    command.env(TOKEN_ENV, credential()?);
    run_helper(command, Duration::from_secs(120), move |input, output| {
        scan(target, input, output)
    })
}

fn run_helper<T: Send + 'static>(
    mut command: Command,
    timeout: Duration,
    read: impl FnOnce(ChildStdin, BufReader<ChildStdout>) -> Result<T> + Send + 'static,
) -> Result<T> {
    let mut child = command.spawn().map_err(|_| "unavailable")?;
    let input = child.stdin.take().unwrap();
    let output = child.stdout.take().unwrap();
    let (send, receive) = mpsc::channel();
    let worker = std::thread::Builder::new().spawn(move || {
        let result = read(input, BufReader::new(output));
        let _ = send.send(result);
    });
    let result = match worker {
        Ok(_) => receive.recv_timeout(timeout).unwrap_or(Err("timeout")),
        Err(_) => Err("failed"),
    };
    let _ = child.kill();
    let _ = child.wait();
    result
}

struct Rpc<W, R> {
    input: W,
    output: R,
    id: u32,
}
impl<W: Write, R: BufRead> Rpc<W, R> {
    fn send(&mut self, message: Value) -> Result<()> {
        writeln!(self.input, "{message}")
            .and_then(|_| self.input.flush())
            .map_err(|_| "unavailable")
    }
    fn request(&mut self, method: &str, params: Value) -> Result<Value> {
        self.id += 1;
        self.send(json!({"jsonrpc":"2.0","id":self.id,"method":method,"params":params}))?;
        let mut line = String::new();
        self.output
            .by_ref()
            .take(2 * 1024 * 1024)
            .read_line(&mut line)
            .map_err(|_| "format")?;
        if line.is_empty() {
            return Err("unavailable");
        }
        if !line.ends_with('\n') {
            return Err("limit");
        }
        let mut value: Value = serde_json::from_str(&line).map_err(|_| "format")?;
        if value["id"] != self.id || value["jsonrpc"] != "2.0" || value.get("error").is_some() {
            return Err("format");
        }
        Ok(value["result"].take())
    }

    fn read(&mut self, tool: &str, args: Value) -> Result<Value> {
        let result = self.request("tools/call", json!({"name":tool,"arguments":args}))?;
        let raw = result["content"][0]["text"].as_str().ok_or("format")?;
        let body: Value = serde_json::from_str(raw).map_err(|_| "format")?;
        if result["isError"] == true || body.get("error").is_some() {
            return Err(match body["error"]["code"].as_str() {
                Some("FEATURE_DISABLED") => "disabled",
                Some("UNAUTHORIZED") => "config",
                _ => "unavailable",
            });
        }
        Ok(body)
    }
}

fn initialize(rpc: &mut Rpc<impl Write, impl BufRead>) -> Result<()> {
    let hello = rpc.request(
        "initialize",
        json!({
            "protocolVersion":"2025-06-18", "capabilities":{},
            "clientInfo":{"name":"shared-calendar","version":env!("CARGO_PKG_VERSION")}
        }),
    )?;
    if hello["serverInfo"]["name"] != "CalendarTask" {
        return Err("unsupported");
    }
    rpc.send(json!({"jsonrpc":"2.0","method":"notifications/initialized"}))
}

fn scan(target: u16, input: impl Write, output: impl BufRead) -> Result<String> {
    let mut rpc = Rpc {
        input,
        output,
        id: 0,
    };
    initialize(&mut rpc)?;
    let calendar = rpc.read("calendar_list", json!({}))?;
    let id = current(&calendar)?;
    let mut text = String::new();
    let mut count = 0;
    for date in dates(target) {
        let day = rpc.read("items_get", json!({"date":date,"calendar_id":id}))?;
        append(&mut text, &mut count, &date, &day)?;
    }
    if current(&rpc.read("calendar_list", json!({}))?)? != id {
        return Err("changed");
    }
    Ok(text)
}

fn dates(year: u16) -> impl Iterator<Item = String> {
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ]
    .into_iter()
    .enumerate()
    .flat_map(move |(m, days)| (1..=days).map(move |d| format!("{year:04}-{:02}-{d:02}", m + 1)))
}

fn current(body: &Value) -> Result<&str> {
    body["current_calendar_id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("format")
}

fn append(text: &mut String, count: &mut usize, date: &str, day: &Value) -> Result<()> {
    if day["date"] != date {
        return Err("changed");
    }
    let lines = day["lines"].as_array().ok_or("format")?;
    if lines.is_empty() {
        return Ok(());
    }
    if *count + lines.len() > MAX_ROWS {
        return Err("limit");
    }
    text.push_str(&format!("[{date}]\n{}\n", "-".repeat(80)));
    for (index, line) in lines.iter().enumerate() {
        let title = export_title(line)?;
        text.push_str(&format!("{}. {title}\n", index + 1));
        if text.len() > MAX_BYTES {
            return Err("limit");
        }
        *count += 1;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_exact_origin_and_generated_path() {
        let origin = "https://calendar.invalid";
        let id = "7f186927-fd35-4996-a230-d5198c08ea63";
        let link = format!("{origin}/__calendar-task-import/{id}");
        assert_eq!(request_id(origin, &link), Some(id));
        for bad in [
            link.replace(".invalid", ".invalid.example"),
            format!("{link}?"),
            format!("{link}#"),
            link.replace(id, "next"),
            link.replace(id, "../invalid"),
        ] {
            assert!(request_id(origin, &bad).is_none());
        }
    }

    #[test]
    fn all_days_including_year_edges() {
        let days = dates(2026).collect::<Vec<_>>();
        assert_eq!(days.len(), 365);
        assert_eq!(days[0], "2026-01-01");
        assert_eq!(days[364], "2026-12-31");
        assert_eq!(dates(2028).count(), 366);
        assert_eq!(dates(2028).nth(59).unwrap(), "2028-02-29");
        assert_eq!(dates(2100).count(), 365);
    }

    #[test]
    fn disabled_and_unmatched_calls_stop() {
        let err = json!({"error":{"code":"FEATURE_DISABLED"}});
        let result = json!({"content":[{"type":"text","text":err.to_string()}],"isError":true});
        let response = format!("{}\n", json!({"jsonrpc":"2.0","id":1,"result":result}));
        let mut rpc = Rpc {
            input: Vec::new(),
            output: response.as_bytes(),
            id: 0,
        };
        assert_eq!(rpc.read("calendar_list", json!({})), Err("disabled"));
        let mut rpc = Rpc {
            input: Vec::new(),
            output: response.as_bytes(),
            id: 1,
        };
        assert_eq!(rpc.read("calendar_list", json!({})), Err("format"));
    }

    #[test]
    fn annual_snapshot_uses_only_reads_and_keeps_duplicates() {
        let mut responses = Vec::new();
        let hello = json!({"serverInfo":{"name":"CalendarTask"}});
        writeln!(
            responses,
            "{}",
            json!({"jsonrpc":"2.0","id":1,"result":hello})
        )
        .unwrap();
        let mut id = 1;
        let mut reply = |body: Value| {
            id += 1;
            let data = json!({"content":[{"type":"text","text":body.to_string()}]});
            writeln!(
                responses,
                "{}",
                json!({"jsonrpc":"2.0","id":id,"result":data})
            )
            .unwrap();
        };
        let account = json!({"current_calendar_id":"source"});
        reply(account.clone());
        for date in dates(2028) {
            let lines = if date == "2028-02-29" {
                json!([{"text":"회의","done":false},{"text":"회의","done":false}])
            } else {
                json!([])
            };
            reply(json!({"date":date,"lines":lines}));
        }
        reply(account);
        let mut written = Vec::new();
        let text = scan(2028, &mut written, responses.as_slice()).unwrap();
        assert_eq!(
            text,
            format!("[2028-02-29]\n{}\n1. 회의\n2. 회의\n", "-".repeat(80))
        );
        let reqs: Vec<Value> = std::str::from_utf8(&written)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(reqs.len(), 370);
        for (request, date) in reqs[3..369].iter().zip(dates(2028)) {
            assert_eq!(
                request["params"],
                json!({"name":"items_get","arguments":{"date":date,"calendar_id":"source"}})
            );
        }
        for n in [2, 369] {
            assert_eq!(reqs[n]["params"]["name"], "calendar_list");
        }
        assert!(scan(2028, Vec::new(), &responses[..responses.len() / 2]).is_err());
        let changed = String::from_utf8(responses).unwrap();
        let last = changed.rfind("source").unwrap();
        let changed = format!("{}other{}", &changed[..last], &changed[last + 6..]);
        assert_eq!(scan(2028, Vec::new(), changed.as_bytes()), Err("changed"));
    }

    #[test]
    fn stop_on_ambiguous_lines_and_limits() {
        let date = "2026-03-01";
        let mut count = 0;
        let mut text = String::new();
        for bad in ["", "a\n2. b", "a\r", "\0", "\u{fffd}"] {
            let day = json!({"date":date,"lines":[{"text":bad,"done":false}]});
            assert_eq!(append(&mut text, &mut count, date, &day), Err("format"));
        }
        count = MAX_ROWS;
        assert_eq!(
            append(
                &mut text,
                &mut count,
                date,
                &json!({"date":date,"lines":[{"text":"a"}]})
            ),
            Err("limit")
        );
        assert_eq!(
            append(
                &mut text,
                &mut 0,
                date,
                &json!({"date":date,"lines":[{"text":"A".repeat(MAX_BYTES),"done":false}]})
            ),
            Err("limit")
        );
    }
    #[test]
    fn only_expected_config_and_export_equivalence() {
        let config = json!({"mcpServers":{"CalendarTask":{"command":"ignored","env":{(TOKEN_ENV):"opaque-fixture-0001"}}}});
        assert_eq!(
            token(config.to_string().as_bytes()).unwrap(),
            "opaque-fixture-0001"
        );
        assert!(token(b"{}").is_err());
        assert_eq!(
            export_title(&json!({"text":"[+]회의","done":true})).unwrap(),
            "회의(완료)"
        );
        assert_eq!(
            export_title(&json!({"text":"<font color=\"#aB0012\">회의</font> 후","done":false}))
                .unwrap(),
            "회의 후"
        );
        assert_eq!(
            export_title(&json!({"text":"[+]보존","done":false})).unwrap(),
            "[+]보존"
        );
    }
    #[test]
    #[ignore = "Requires an installed, pinned CalendarTask helper. Queries tool metadata without credentials."]
    fn installed_tool_metadata() {
        let (command, _verified_file) = verified_helper().unwrap();
        let list = run_helper(command, Duration::from_secs(10), |input, output| {
            let mut rpc = Rpc {
                input,
                output,
                id: 0,
            };
            initialize(&mut rpc)?;
            rpc.request("tools/list", json!({}))
        })
        .unwrap();
        let tools = list["tools"].as_array().unwrap();
        let schema =
            |name: &str| &tools.iter().find(|tool| tool["name"] == name).unwrap()["inputSchema"];
        assert_eq!(schema("items_get")["required"], json!(["date"]));
        assert_eq!(schema("items_get")["properties"]["date"]["type"], "string");
        assert_eq!(schema("calendar_list")["properties"], json!({}));
        println!(
            "Installed CalendarTask helper listed {} tools without credentials",
            tools.len()
        );
    }

    #[test]
    #[ignore = "Local CalendarTask integration. Reads this year's grid but never prints or sends its contents."]
    fn installed_read_only() {
        let text = query(year()).unwrap();
        if let Some(path) = env::var_os("CALENDAR_TEST_EXPORT") {
            fn entries(text: &str) -> Vec<(&str, &str)> {
                let mut day = "";
                let mut rows = Vec::new();
                for line in text.trim_start_matches('\u{feff}').split(['\r', '\n']) {
                    if line.starts_with('[') && line.ends_with(']') {
                        day = line;
                    } else if let Some((idx, title)) = line.split_once(". ") {
                        if idx.parse::<usize>().is_ok() {
                            rows.push((day, title));
                        }
                    }
                }
                rows
            }
            let export = fs::read_to_string(path).unwrap();
            let mut old = entries(&export);
            let current = entries(&text);
            let mut matched = 0;
            for row in &current {
                if let Some(i) = old.iter().position(|entry| entry == row) {
                    old.swap_remove(i);
                    matched += 1;
                }
            }
            println!(
                "Year rows {}, exact export matches {matched}",
                current.len()
            );
        }
        println!(
            "Year scan complete. Empty: {}, bytes: {}",
            text.is_empty(),
            text.len()
        );
    }
}
