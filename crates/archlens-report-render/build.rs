use std::path::PathBuf;

fn main() {
    let manifest = PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").expect("set by cargo"));
    let bundle = manifest.join("../../node_modules/elkjs/lib/elk.bundled.js");
    println!("cargo::rerun-if-changed={}", bundle.display());
    let source = if bundle.is_file() {
        format!("Some(include_str!({:?}))", bundle)
    } else {
        "None".to_string()
    };
    let out = PathBuf::from(std::env::var_os("OUT_DIR").expect("set by cargo"));
    std::fs::write(
        out.join("elkjs_bundle.rs"),
        format!("pub const ELKJS_BUNDLE: Option<&'static str> = {source};\n"),
    )
    .expect("write embedded ELK bundle reference");
}
