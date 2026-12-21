use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use windows_sys::Win32::Foundation::{LPARAM, RECT};
use windows_sys::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO,
};
use windows_sys::Win32::Storage::FileSystem::{
    MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
};
use windows_sys::Win32::UI::HiDpi::{GetDpiForMonitor, GetDpiForSystem, MDT_EFFECTIVE_DPI};
use windows_sys::Win32::UI::WindowsAndMessaging::MONITORINFOF_PRIMARY;

pub const MIN_OPACITY: i32 = 55;
pub const DEFAULT_OPACITY: i32 = 88;
const MAX_SETTINGS_BYTES: u64 = 4096;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "PascalCase")]
pub struct Bounds {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl Bounds {
    pub fn from_rect(rect: RECT) -> Self {
        Self {
            x: rect.left,
            y: rect.top,
            width: rect.right - rect.left,
            height: rect.bottom - rect.top,
        }
    }

    fn overlap(self, other: Self) -> i64 {
        let width = (self.x + self.width).min(other.x + other.width) - self.x.max(other.x);
        let height = (self.y + self.height).min(other.y + other.height) - self.y.max(other.y);
        i64::from(width.max(0)) * i64::from(height.max(0))
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "PascalCase")]
pub struct Layout {
    #[serde(flatten)]
    pub bounds: Bounds,
    pub opacity: i32,
    #[serde(skip_serializing_if = "is_false")]
    pub widget: bool,
    #[serde(
        skip_serializing_if = "Frame::is_default",
        deserialize_with = "Frame::read"
    )]
    pub frame: Frame,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "PascalCase")]
pub struct Frame {
    #[serde(rename = "Color")]
    rgb: u32,
    pub width: i32,
}

impl Default for Frame {
    fn default() -> Self {
        Self {
            rgb: 0x24584b,
            width: 2,
        }
    }
}

impl Frame {
    pub fn from_input(color: &str, width: i32) -> Option<Self> {
        let hex = color.strip_prefix('#')?;
        if hex.len() != 6
            || !hex.bytes().all(|b| b.is_ascii_hexdigit())
            || !(1..=4).contains(&width)
        {
            return None;
        }
        let rgb = u32::from_str_radix(hex, 16).ok()?;
        Some(Self { rgb, width })
    }

    pub fn color(self) -> String {
        format!("#{:06x}", self.rgb)
    }

    pub fn color_ref(self) -> u32 {
        u32::from_le_bytes([
            (self.rgb >> 16) as u8,
            (self.rgb >> 8) as u8,
            self.rgb as u8,
            0,
        ])
    }

    fn is_default(&self) -> bool {
        *self == Self::default()
    }

    fn read<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(d)?;
        let defaults = Self::default();
        Ok(Self {
            rgb: value["Color"]
                .as_u64()
                .filter(|rgb| *rgb <= 0xffffff)
                .map_or(defaults.rgb, |rgb| rgb as u32),
            width: value["Width"]
                .as_i64()
                .filter(|width| (1..=4).contains(width))
                .map_or(defaults.width, |width| width as i32),
        })
    }
}

fn is_false(value: &bool) -> bool {
    !value
}

#[derive(Clone, Copy)]
pub struct WorkArea {
    bounds: Bounds,
    dpi: u32,
    primary: bool,
}

pub fn scale(value: i32, dpi: u32) -> i32 {
    (value * dpi as i32 + 48) / 96
}

impl WorkArea {
    pub fn minimum(self, dpi: u32) -> (i32, i32) {
        (
            scale(438, dpi).min(self.bounds.width),
            scale(360, dpi).min(self.bounds.height),
        )
    }

    fn constrain(self, bounds: Bounds) -> Bounds {
        let area = self.bounds;
        let (min_width, min_height) = self.minimum(self.dpi);
        let width = bounds.width.clamp(min_width, area.width);
        let height = bounds.height.clamp(min_height, area.height);
        Bounds {
            x: bounds.x.clamp(area.x, area.x + area.width - width),
            y: bounds.y.clamp(area.y, area.y + area.height - height),
            width,
            height,
        }
    }

    fn defaults(self) -> Bounds {
        let area = self.bounds;
        let width = scale(960, self.dpi).min(area.width * 84 / 100);
        let height = scale(690, self.dpi).min(area.height * 84 / 100);
        Bounds {
            x: area.x + (area.width - width) * 3 / 4,
            y: area.y + (area.height - height) / 2,
            width,
            height,
        }
    }
}

pub fn work_area(monitor: HMONITOR) -> Option<WorkArea> {
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if unsafe { GetMonitorInfoW(monitor, &mut info) } == 0 {
        return None;
    }
    let bounds = Bounds::from_rect(info.rcWork);
    if bounds.width <= 0 || bounds.height <= 0 {
        return None;
    }
    let mut dpi = 0;
    let mut dpi_y = 0;
    if unsafe { GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi, &mut dpi_y) } < 0 || dpi == 0
    {
        dpi = unsafe { GetDpiForSystem() }.max(96);
    }
    Some(WorkArea {
        bounds,
        dpi,
        primary: info.dwFlags & MONITORINFOF_PRIMARY != 0,
    })
}

pub fn work_areas() -> Vec<WorkArea> {
    unsafe extern "system" fn collect(
        monitor: HMONITOR,
        _: HDC,
        _: *mut RECT,
        context: LPARAM,
    ) -> i32 {
        if let Some(area) = work_area(monitor) {
            // EnumDisplayMonitors invokes this callback synchronously on the calling thread.
            unsafe { &mut *(context as *mut Vec<WorkArea>) }.push(area);
        }
        1
    }
    let mut areas = Vec::new();
    unsafe {
        EnumDisplayMonitors(
            std::ptr::null_mut(),
            std::ptr::null(),
            Some(collect),
            (&mut areas as *mut Vec<WorkArea>) as LPARAM,
        );
    }
    areas
}

fn primary(areas: &[WorkArea]) -> WorkArea {
    areas
        .iter()
        .find(|area| area.primary)
        .or(areas.first())
        .copied()
        .unwrap_or(WorkArea {
            bounds: Bounds {
                x: 0,
                y: 0,
                width: 1024,
                height: 768,
            },
            dpi: 96,
            primary: true,
        })
}

pub fn constrain(bounds: Bounds, areas: &[WorkArea]) -> Bounds {
    let mut target = primary(areas);
    let mut largest_overlap = 0;
    for area in areas {
        let overlap = bounds.overlap(area.bounds);
        if overlap > largest_overlap {
            largest_overlap = overlap;
            target = *area;
        }
    }
    target.constrain(bounds)
}

impl Layout {
    pub fn restore(path: &Path, areas: &[WorkArea]) -> Self {
        let saved = read(path).unwrap_or_default();
        let bounds = saved.bounds;
        let valid_bounds = (1..=65536).contains(&bounds.width)
            && (1..=65536).contains(&bounds.height)
            && (-65536..=65536).contains(&bounds.x)
            && (-65536..=65536).contains(&bounds.y);
        Self {
            widget: saved.widget,
            frame: saved.frame,
            bounds: constrain(
                if valid_bounds {
                    bounds
                } else {
                    primary(areas).defaults()
                },
                areas,
            ),
            opacity: if (MIN_OPACITY..=100).contains(&saved.opacity) {
                saved.opacity
            } else {
                DEFAULT_OPACITY
            },
        }
    }

    pub fn save(self, path: &Path) -> io::Result<()> {
        if let Some(parent) = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
        {
            fs::create_dir_all(parent)?;
        }
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let temporary = path.with_extension(format!("json.{}.{}.tmp", std::process::id(), nonce));
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        let result = (|| {
            serde_json::to_writer(&file, &self)?;
            file.sync_all()?;
            drop(file);
            let from: Vec<_> = temporary.as_os_str().encode_wide().chain([0]).collect();
            let to: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
            if unsafe {
                MoveFileExW(
                    from.as_ptr(),
                    to.as_ptr(),
                    MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
                )
            } == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(temporary);
        }
        result
    }
}

fn read(path: &Path) -> Option<Layout> {
    let mut data = Vec::new();
    File::open(path)
        .ok()?
        .take(MAX_SETTINGS_BYTES + 1)
        .read_to_end(&mut data)
        .ok()?;
    if data.len() as u64 > MAX_SETTINGS_BYTES {
        return None;
    }
    serde_json::from_slice(data.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&data)).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_layout_and_dpi_monitor_recovery() {
        let legacy: Layout =
            serde_json::from_str(r#"{"X":-1000,"Y":80,"Width":510,"Height":475,"Opacity":71}"#)
                .unwrap();
        assert_eq!(legacy.bounds.x, -1000);
        assert!(!legacy.widget);
        assert_eq!(legacy.frame, Frame::default());
        assert!(serde_json::to_value(legacy).unwrap().get("Frame").is_none());
        assert_eq!(serde_json::to_value(legacy).unwrap()["Opacity"], 71);
        assert_eq!(serde_json::to_value(legacy).unwrap()["Width"], 510);
        let primary = WorkArea {
            bounds: Bounds {
                x: 0,
                y: 0,
                width: 1920,
                height: 1040,
            },
            dpi: 96,
            primary: true,
        };
        let secondary = WorkArea {
            bounds: Bounds {
                x: -1280,
                y: 0,
                width: 1280,
                height: 980,
            },
            dpi: 144,
            primary: false,
        };
        assert_eq!(
            constrain(legacy.bounds, &[primary, secondary]),
            Bounds {
                x: -1000,
                y: 80,
                width: 657,
                height: 540
            },
        );
        assert_eq!(
            constrain(legacy.bounds, &[primary]),
            Bounds {
                x: 0,
                ..legacy.bounds
            },
        );
    }

    #[test]
    fn custom_frame_round_trip_and_invalid_values() {
        let frame = Frame::from_input("#aB00ff", 4).unwrap();
        assert_eq!(frame.color(), "#ab00ff");
        assert_eq!(frame.color_ref(), 0xff00ab);
        let custom = Layout {
            frame,
            ..Layout::default()
        };
        let json = serde_json::to_string(&custom).unwrap();
        assert_eq!(serde_json::from_str::<Layout>(&json).unwrap(), custom);
        for (color, width) in [("#abcd", 4), ("#+01111", 3), ("#abcdef", 0), ("#ffffff", 5)] {
            assert!(Frame::from_input(color, width).is_none());
        }
        let invalid: Layout = serde_json::from_str(
            r#"{"Width":900,"Opacity":77,"Widget":true,"Frame":{"Color":false,"Width":9000}}"#,
        )
        .unwrap();
        assert_eq!(invalid.frame, Frame::default());
        assert_eq!(
            (invalid.bounds.width, invalid.opacity, invalid.widget),
            (900, 77, true)
        );
        let invalid: Layout = serde_json::from_str(r#"{"Opacity":66,"Frame":"wrong"}"#).unwrap();
        assert_eq!(invalid.frame, Frame::default());
        assert_eq!(invalid.opacity, 66);
    }

    #[test]
    fn invalid_and_oversized_restore_and_atomic_replace() {
        let dir = std::env::temp_dir().join(format!(
            "shared-calendar-window-test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
        ));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("window.json");
        let defaults = Layout::restore(&path, &[]);
        fs::write(
            &path,
            r#"{"X":1,"Y":0,"Width":70000,"Height":495,"Opacity":69}"#,
        )
        .unwrap();
        assert_eq!(
            Layout::restore(&path, &[]),
            Layout {
                opacity: 69,
                ..defaults
            }
        );
        fs::write(&path, "{malformed").unwrap();
        assert_eq!(Layout::restore(&path, &[]), defaults);
        let oversized = format!("{{\"Opacity\": 55{}}}", " ".repeat(4096));
        fs::write(&path, oversized).unwrap();
        assert_eq!(Layout::restore(&path, &[]), defaults);
        Layout {
            opacity: 60,
            ..defaults
        }
        .save(&path)
        .unwrap();
        assert_eq!(Layout::restore(&path, &[]).opacity, 60);
        Layout {
            opacity: 90,
            ..defaults
        }
        .save(&path)
        .unwrap();
        assert_eq!(Layout::restore(&path, &[]).opacity, 90);
        assert_eq!(dir.read_dir().unwrap().count(), 1);
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
