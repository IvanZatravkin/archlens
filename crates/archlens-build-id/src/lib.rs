//! Hash of the sources a binary is built from. `build.rs` compiles it into the producer identity,
//! and the cache tests compile it to check it, so it depends on `std` and `sha2` only.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

/// Everything compiled into a binary, as paths under the workspace root. `crates` covers each
/// crate's sources, manifest and data files; the font is read by `include_bytes!` from outside it.
pub const HASHED_PATHS: &[&str] = &[
    "Cargo.toml",
    "Cargo.lock",
    "crates",
    "src/pictures/LiberationSans-Regular.ttf",
];

fn collect(path: &Path, files: &mut Vec<PathBuf>) -> io::Result<()> {
    if !fs::metadata(path)?.is_dir() {
        files.push(path.to_path_buf());
        return Ok(());
    }
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let name = entry.file_name();
        // Editor droppings and a crate's own build output are not sources.
        if name.to_string_lossy().starts_with('.') || name == "target" {
            continue;
        }
        collect(&entry.path(), files)?;
    }
    Ok(())
}

/// SHA-256 over the relative name, length and bytes of every file under [`HASHED_PATHS`].
pub fn source_hash(root: &Path) -> io::Result<String> {
    let mut files = Vec::new();
    for path in HASHED_PATHS {
        collect(&root.join(path), &mut files)?;
    }
    let mut named: Vec<(String, PathBuf)> = files
        .into_iter()
        .map(|file| {
            let relative = file.strip_prefix(root).unwrap_or(&file);
            (relative.to_string_lossy().replace('\\', "/"), file)
        })
        .collect();
    named.sort();
    let mut hash = Sha256::new();
    for (name, file) in named {
        let bytes = fs::read(file)?;
        hash.update(format!("{name}\0{}\0", bytes.len()));
        hash.update(bytes);
    }
    Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect())
}
