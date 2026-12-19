use std::{env, path::PathBuf, process::Command};

fn main() {
    for file in [
        "../desktop/calendar.ico",
        "calendar.rc",
        "calendar.manifest",
    ] {
        println!("cargo:rerun-if-changed={file}");
    }
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let resource = out.join("calendar.o");
    let version = env!("CARGO_PKG_VERSION");
    let rc_file = std::fs::read_to_string("calendar.rc")
        .unwrap()
        .replace("VERSION_COMMAS", &version.replace('.', ","))
        .replace("VERSION_TEXT", version);
    std::fs::write(out.join("calendar.rc"), rc_file).unwrap();
    let rc = Command::new("windres")
        .arg("-i")
        .arg(out.join("calendar.rc"))
        .args(["-O", "coff", "-o"])
        .arg(&resource)
        .status()
        .expect("MinGW windres is required");
    assert!(rc.success());
    println!("cargo:rustc-link-arg={}", resource.display());
}
