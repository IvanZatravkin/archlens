use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use archlens_core::js::node_fs_error;

/// Removes a directory, or a file in its place, as `fs.rmSync` with `recursive` does.
pub(super) fn remove_entry(cache_root: &Path, path: &Path) -> std::io::Result<()> {
    let expect_dir = fs::symlink_metadata(path)?.is_dir();
    remove_if_inside_cache(cache_root, path, expect_dir)
}

pub(super) fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        // Without /proc nothing tells a dead owner from a live one, so its file stays.
        !Path::new("/proc/self").exists() || Path::new(&format!("/proc/{pid}")).exists()
    }
    #[cfg(not(unix))]
    {
        pid == std::process::id()
    }
}

fn extract_tmp_pid(name: &str) -> Option<u32> {
    if !name.ends_with(".tmp") {
        return None;
    }
    let parts: Vec<&str> = name.split('.').collect();
    if parts.len() >= 3 {
        parts[parts.len() - 3].parse::<u32>().ok()
    } else {
        None
    }
}

pub(super) fn is_real_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir())
}

/// Checks that every directory strictly below `cache_root` through `dir` is a real directory
/// (never a symlink or non-directory), allowing `cache_root` itself to be linked.
/// When `allow_missing_suffix` is true, components that do not exist yet are permitted.
pub(super) fn check_real_dirs_under_cache(
    cache_root: &Path,
    dir: &Path,
    allow_missing_suffix: bool,
) -> Result<(), String> {
    let rel = dir.strip_prefix(cache_root).map_err(|_| {
        format!(
            "cache directory {} is outside cache root {}",
            dir.display(),
            cache_root.display()
        )
    })?;
    let mut cur = cache_root.to_path_buf();
    for comp in rel.components() {
        if !matches!(comp, std::path::Component::Normal(_)) {
            return Err(format!(
                "cache directory {} escapes cache root {}",
                dir.display(),
                cache_root.display()
            ));
        }
        cur.push(comp);
        match fs::symlink_metadata(&cur) {
            Ok(meta) if meta.is_dir() => {}
            Ok(meta) => {
                let what = if meta.is_symlink() {
                    "a symlink"
                } else {
                    "not a directory"
                };
                return Err(format!("cache folder {} is {what}", cur.display()));
            }
            Err(error) if error.kind() == ErrorKind::NotFound && allow_missing_suffix => {
                return Ok(());
            }
            Err(error) => return Err(fs_error(error, "lstat", &cur)),
        }
    }
    Ok(())
}
pub(super) fn real_dirs_under_cache(cache_root: &Path, dir: &Path) -> bool {
    check_real_dirs_under_cache(cache_root, dir, false).is_ok()
}

pub(super) fn remove_if_inside_cache(
    cache_root: &Path,
    path: &Path,
    expect_dir: bool,
) -> std::io::Result<()> {
    let ok_parent = path
        .parent()
        .is_some_and(|p| real_dirs_under_cache(cache_root, p));
    let ok_self =
        fs::symlink_metadata(path).is_ok_and(|m| if expect_dir { m.is_dir() } else { m.is_file() });
    if !ok_parent || !ok_self {
        return Err(std::io::Error::from(ErrorKind::NotFound));
    }
    if expect_dir {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
}

/// Removes the staging files of writers that are gone, ignoring symlinks and re-checking the
/// parent chain inside `cache_root` before each deletion.
pub(super) fn clean_orphan_temps(
    cache_root: &Path,
    dir: &Path,
    mut record_error: impl FnMut(std::io::Error, &'static str, &Path),
) -> usize {
    if !real_dirs_under_cache(cache_root, dir) {
        return 0;
    }
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) => {
            if error.kind() != ErrorKind::NotFound {
                record_error(error, "scandir", dir);
            }
            return 0;
        }
    };
    let mut removed = 0;
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                record_error(error, "scandir", dir);
                continue;
            }
        };
        if extract_tmp_pid(&entry.file_name().to_string_lossy())
            .is_some_and(|pid| !is_pid_alive(pid))
            && remove_if_inside_cache(cache_root, &entry.path(), false).is_ok()
        {
            removed += 1;
        }
    }
    removed
}

pub(super) fn fs_error(error: std::io::Error, syscall: &str, path: &Path) -> String {
    let shown = path.to_string_lossy();
    match node_fs_error(error.kind(), syscall, &shown) {
        Some(message) => message,
        None => format!("{shown}: {error}"),
    }
}
