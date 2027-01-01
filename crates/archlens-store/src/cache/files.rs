use std::fs::{self, FileTimes, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::SystemTime;

use super::containment::remove_if_inside_cache;
use super::layout::CacheError;

static TMP_NONCE: AtomicU64 = AtomicU64::new(1);

pub(super) fn next_nonce() -> u64 {
    TMP_NONCE.fetch_add(1, Ordering::Relaxed)
}

pub(super) fn atomic_write_bytes(
    cache_root: Option<&Path>,
    dest: &Path,
    data: &[u8],
) -> Result<(), CacheError> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)?;
    }
    let pid = std::process::id();
    let nonce = next_nonce();
    let fname = dest.file_name().and_then(|s| s.to_str()).unwrap_or("entry");
    let tmp = dest.with_file_name(format!(".{fname}.{pid}.{nonce}.tmp"));
    let mut f = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
    if let Err(e) = f.write_all(data).and_then(|_| f.sync_data()) {
        drop(f);
        if let Some(cache_root) = cache_root {
            let _ = remove_if_inside_cache(cache_root, &tmp, false);
        }
        return Err(e.into());
    }
    drop(f);
    if let Err(e) = fs::rename(&tmp, dest) {
        if let Some(cache_root) = cache_root {
            let _ = remove_if_inside_cache(cache_root, &tmp, false);
        }
        return Err(e.into());
    }
    Ok(())
}

/// Reads `path` only when it is an ordinary file, never following a symlink.
pub(super) fn read_regular_file(path: &Path) -> Option<Vec<u8>> {
    fs::symlink_metadata(path)
        .ok()
        .filter(|meta| meta.is_file())
        .and_then(|_| fs::read(path).ok())
}

pub(super) fn touch_mtime(path: &Path) {
    let _ = fs::set_times(path, FileTimes::new().set_modified(SystemTime::now()));
}
