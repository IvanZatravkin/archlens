//! Native ArchLens CLI and loopback `archlens-serve` HTTP server.
//! Zero `tsrs_*` dependencies.
//! @feature native-rust-engine-port

use std::io::Write;

use archlens_core::js::node_fs_error_or_display;

pub mod analysis;
pub mod args;
pub mod commands;
pub mod inputs;
pub mod query;
pub mod server;
pub mod timings;

// @topic review-tree-partitioning
/// The viewer files a page is built from; `None` when the binary was built without them.
pub fn viewer_assets() -> Option<archlens_store::review_page::ViewerAssets> {
    include!(concat!(env!("OUT_DIR"), "/viewer_assets.rs"))
}

/// `console.log`: a reader that closed the pipe early is not an error.
pub fn print_line(text: &str) {
    let _ = writeln!(std::io::stdout(), "{text}");
}

/// `console.error`: unlike `eprintln!`, a closed stderr does not stop the command.
pub fn print_error_line(text: &str) {
    let _ = writeln!(std::io::stderr(), "{text}");
}

/// The process working directory. There is no stand-in for one that cannot be read or named: a
/// relative `--out` would be written somewhere else.
pub fn current_dir() -> Result<String, String> {
    let dir = std::env::current_dir()
        .map_err(|error| format!("Cannot read the current directory: {error}"))?;
    dir.into_os_string().into_string().map_err(|dir| {
        format!(
            "The current directory is not valid UTF-8: {}",
            dir.to_string_lossy()
        )
    })
}

// @topic path-safety-normalization
/// Refuses a file that its name, read from the input, would place outside `--out`. Both paths are
/// absolute and normalised.
pub fn check_inside_out(out_dir: &str, dest: &str, rel_file: &str) -> Result<(), String> {
    if dest != out_dir && !dest.starts_with(&format!("{out_dir}/")) {
        return Err(format!("Refusing to write file outside --out: {rel_file}"));
    }
    Ok(())
}

// @topic path-safety-normalization
/// Checks that `dest` stays inside `out_dir`, traverses no symlink escaping `out_dir` (or
/// dangling), resolves existing parents to directories and existing destinations to regular
/// files, and does not write through a hard link (`nlink > 1`).
pub fn check_out_file(out_dir: &str, dest: &str, rel_file: &str) -> Result<(), String> {
    use std::io::ErrorKind;
    use std::path::Path;
    check_inside_out(out_dir, dest, rel_file)?;
    if dest == out_dir {
        return Err(format!("Refusing to write file over directory: {rel_file}"));
    }
    let real_out = match std::fs::canonicalize(out_dir) {
        Ok(path) => path,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(fs_message(&error, "realpath", out_dir)),
    };
    let rel = Path::new(dest)
        .strip_prefix(out_dir)
        .unwrap_or_else(|_| Path::new(rel_file));
    let components: Vec<_> = rel.components().collect();
    if components.is_empty() {
        return Err(format!("Refusing to write file over directory: {rel_file}"));
    }
    let mut cursor = real_out.clone();
    for (idx, component) in components.iter().enumerate() {
        let is_final = idx + 1 == components.len();
        cursor.push(component);
        let meta = match std::fs::symlink_metadata(&cursor) {
            Ok(meta) => meta,
            Err(error) if error.kind() == ErrorKind::NotFound => break,
            Err(error) => return Err(fs_message(&error, "lstat", &cursor.to_string_lossy())),
        };
        let resolved_meta = if meta.is_symlink() {
            let target = std::fs::canonicalize(&cursor).map_err(|error| {
                if error.kind() == ErrorKind::NotFound {
                    format!("Refusing to write through symlink outside --out: {rel_file}")
                } else {
                    fs_message(&error, "realpath", &cursor.to_string_lossy())
                }
            })?;
            if !target.starts_with(&real_out) {
                return Err(format!(
                    "Refusing to write through symlink outside --out: {rel_file}"
                ));
            }
            cursor = target;
            std::fs::metadata(&cursor)
                .map_err(|error| fs_message(&error, "stat", &cursor.to_string_lossy()))?
        } else {
            meta
        };
        if is_final {
            if !resolved_meta.is_file() {
                return Err(format!(
                    "Refusing to write file over non-regular path: {rel_file}"
                ));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if resolved_meta.nlink() > 1 {
                    return Err(format!(
                        "Refusing to write through hard link inside --out: {rel_file}"
                    ));
                }
            }
        } else if !resolved_meta.is_dir() {
            return Err(format!(
                "Refusing to write file through non-directory path: {rel_file}"
            ));
        }
    }
    Ok(())
}

/// The message Node gives for a failed file system call.
pub fn fs_message(error: &std::io::Error, syscall: &str, path: &str) -> String {
    node_fs_error_or_display(error, syscall, path)
}

#[cfg(test)]
mod tests {
    use super::check_inside_out;
    use archlens_core::js::{path_join, path_resolve};

    #[test]
    fn every_form_of_out_holds_its_own_files_and_nothing_outside() {
        for out in [
            ".",
            "./",
            "rel",
            "./rel",
            "rel/",
            "a/..",
            "../rel",
            "/tmp/out",
            "missing/../..",
        ] {
            let out = path_resolve("/work/here", &[out]);
            let inside = path_join(&[&out, "cards/a.txt"]);
            assert_eq!(check_inside_out(&out, &inside, "a"), Ok(()), "{out}");
            let outside = path_join(&[&out, "cards/../../a.txt"]);
            assert!(check_inside_out(&out, &outside, "a").is_err(), "{out}");
        }
    }
}
