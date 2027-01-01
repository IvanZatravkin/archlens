//! Embeds the review viewer files of `dist/`, when the workspace holds them.

use std::path::PathBuf;

use archlens_build_id as source_hash;

const FILES: [(&str, &str); 3] = [
    ("bundle", "dist/review-viewer/bundle.js"),
    ("style", "dist/review-viewer/style.css"),
    ("shell", "dist/review-viewer/shell.html"),
];

fn main() {
    let dir = |name| PathBuf::from(std::env::var_os(name).expect("set by cargo"));
    let root = dir("CARGO_MANIFEST_DIR").join("../..");
    // A directory is scanned for newer files, added ones included.
    for path in source_hash::HASHED_PATHS {
        println!("cargo::rerun-if-changed={}", root.join(path).display());
    }
    let hash = source_hash::source_hash(&root).expect("workspace sources are readable");
    println!("cargo::rustc-env=ARCHLENS_SOURCE_SHA256={hash}");

    let mut fields = String::new();
    let mut complete = true;
    for (field, file) in FILES {
        let path = root.join(file);
        println!("cargo::rerun-if-changed={}", path.display());
        complete &= path.is_file();
        fields.push_str(&format!(
            "    {field}: include_str!({:?}),\n",
            path.display().to_string()
        ));
    }
    // A missing viewer never fails the build: Rust work needs no Node.
    let code = if complete {
        format!(
            "archlens_report_render::embedded_elkjs().map(|elk| archlens_store::review_page::ViewerAssets {{\n{fields}    elk,\n}})\n"
        )
    } else {
        "None\n".to_string()
    };
    std::fs::write(dir("OUT_DIR").join("viewer_assets.rs"), code).expect("write to OUT_DIR");
}
