use std::collections::HashSet;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use super::containment::{
    clean_orphan_temps, fs_error, is_pid_alive, is_real_dir, real_dirs_under_cache, remove_entry,
    remove_if_inside_cache,
};
use super::layout::{
    BUNDLE_KINDS, CacheError, CacheLayout, CacheRunStats, DEFAULT_MAX_BUNDLE_ENTRIES,
    DEFAULT_MAX_ENGINE_BYTES, PruneStats,
};

fn mtime_millis(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn dir_byte_size(dir: &Path, first_error: &mut Option<CacheError>) -> u64 {
    let mut total = 0u64;
    let rd = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(error) => {
            if error.kind() != ErrorKind::NotFound {
                first_error
                    .get_or_insert_with(|| CacheError::Invalid(fs_error(error, "scandir", dir)));
            }
            return 0;
        }
    };
    for ent in rd {
        let ent = match ent {
            Ok(ent) => ent,
            Err(error) => {
                first_error
                    .get_or_insert_with(|| CacheError::Invalid(fs_error(error, "scandir", dir)));
                continue;
            }
        };
        let path = ent.path();
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_dir() => total += dir_byte_size(&path, first_error),
            Ok(meta) if meta.is_file() => total += meta.len(),
            Ok(_) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => {
                first_error
                    .get_or_insert_with(|| CacheError::Invalid(fs_error(error, "lstat", &path)));
            }
        }
    }
    total
}

/// A path, its size and its modification time.
pub(super) type Entry = (PathBuf, u64, u128);

#[derive(Default)]
struct Inventory {
    stores: Vec<Entry>,
    legacy_stores: Vec<PathBuf>,
    bundles: Vec<Entry>,
    bundle_temps: Vec<PathBuf>,
    /// The per-producer directories of every kind.
    content_dirs: Vec<PathBuf>,
    /// First non-ENOENT error encountered while reading cache directories.
    first_error: Option<CacheError>,
}

fn read_dir_entries(dir: &Path, first_error: &mut Option<CacheError>) -> Vec<(PathBuf, String)> {
    let rd = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(error) => {
            if error.kind() != ErrorKind::NotFound {
                first_error
                    .get_or_insert_with(|| CacheError::Invalid(fs_error(error, "scandir", dir)));
            }
            return Vec::new();
        }
    };
    let mut out = Vec::new();
    for entry in rd {
        match entry {
            Ok(e) => out.push((e.path(), e.file_name().to_string_lossy().into_owned())),
            Err(error) => {
                first_error
                    .get_or_insert_with(|| CacheError::Invalid(fs_error(error, "scandir", dir)));
            }
        }
    }
    out
}

fn real_kind_dir(
    cache_root: &Path,
    kind: &str,
    warn: bool,
    first_error: &mut Option<CacheError>,
) -> Option<PathBuf> {
    let dir = cache_root.join(kind);
    let meta = match fs::symlink_metadata(&dir) {
        Ok(meta) => meta,
        Err(error) => {
            if error.kind() != ErrorKind::NotFound {
                first_error
                    .get_or_insert_with(|| CacheError::Invalid(fs_error(error, "lstat", &dir)));
            }
            return None;
        }
    };
    if meta.is_dir() {
        return Some(dir);
    }
    if warn {
        let what = if meta.is_symlink() {
            "a symlink"
        } else {
            "not a directory"
        };
        let _ = writeln!(
            std::io::stderr(),
            "Warning: cache folder {} is {what} and is no longer cleaned",
            dir.display()
        );
    }
    None
}

fn scan_cache(cache_root: &Path, warn: bool) -> Inventory {
    let mut inv = Inventory::default();
    let mut first_error = None;
    if let Some(engine_root) = real_kind_dir(cache_root, "engine-store", warn, &mut first_error) {
        for (dir, _) in read_dir_entries(&engine_root, &mut first_error)
            .into_iter()
            .filter(|(p, _)| is_real_dir(p))
        {
            let before_err = first_error.is_some();
            for (path, name) in read_dir_entries(&dir, &mut first_error) {
                let meta = match fs::symlink_metadata(&path) {
                    Ok(meta) => meta,
                    Err(error) => {
                        if error.kind() != ErrorKind::NotFound {
                            first_error.get_or_insert_with(|| {
                                CacheError::Invalid(fs_error(error, "lstat", &path))
                            });
                        }
                        continue;
                    }
                };
                if !meta.is_file() {
                    continue;
                }
                if name.ends_with(".json") {
                    inv.legacy_stores.push(path);
                } else if [".alst.zst", ".v8.gz", ".json.gz"]
                    .iter()
                    .any(|e| name.ends_with(e))
                {
                    inv.stores.push((path, meta.len(), mtime_millis(&meta)));
                }
            }
            if before_err == first_error.is_some() {
                inv.content_dirs.push(dir);
            }
        }
    }
    for kind in BUNDLE_KINDS {
        let Some(kind_root) = real_kind_dir(cache_root, kind, warn, &mut first_error) else {
            continue;
        };
        for (dir, _) in read_dir_entries(&kind_root, &mut first_error)
            .into_iter()
            .filter(|(p, _)| is_real_dir(p))
        {
            for (path, name) in read_dir_entries(&dir, &mut first_error) {
                let meta = match fs::symlink_metadata(&path) {
                    Ok(meta) => meta,
                    Err(error) => {
                        if error.kind() != ErrorKind::NotFound {
                            first_error.get_or_insert_with(|| {
                                CacheError::Invalid(fs_error(error, "lstat", &path))
                            });
                        }
                        continue;
                    }
                };
                if name.starts_with(".tmp-") {
                    if !meta.is_symlink() {
                        inv.bundle_temps.push(path);
                    }
                } else if meta.is_dir() {
                    let size = dir_byte_size(&path, &mut first_error);
                    inv.bundles.push((path, size, mtime_millis(&meta)));
                }
            }
            inv.content_dirs.push(dir);
        }
    }
    inv.first_error = first_error;
    inv
}

pub(super) fn summary_totals(cache_root: Option<&Path>) -> (PruneStats, Option<CacheError>) {
    let inv = cache_root
        .map(|root| scan_cache(root, false))
        .unwrap_or_default();
    let totals = PruneStats {
        engine_count: inv.stores.len(),
        bundle_count: inv.bundles.len(),
        total_bytes: inv
            .stores
            .iter()
            .chain(&inv.bundles)
            .map(|entry| entry.1)
            .sum(),
        ..PruneStats::default()
    };
    (totals, inv.first_error)
}

/// Keeps the entries this run touched, then the newest others while `fits` says so for the count
/// and bytes already kept. Entries whose deletion fails with a non-ENOENT error stay counted and
/// record the first error.
pub(super) fn evict(
    mut entries: Vec<Entry>,
    active: &HashSet<PathBuf>,
    fits: impl Fn(usize, u64, u64) -> bool,
    remove: impl Fn(&Path) -> std::io::Result<()>,
    syscall: &str,
    first_error: &mut Option<CacheError>,
) -> (usize, u64, usize) {
    entries.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.0.cmp(&b.0)));
    let (mut count, mut bytes, mut removed) = (0, 0u64, 0);
    let (touched, others): (Vec<Entry>, Vec<Entry>) =
        entries.into_iter().partition(|e| active.contains(&e.0));
    for (_, size, _) in &touched {
        count += 1;
        bytes += size;
    }
    for (path, size, _) in &others {
        if fits(count, bytes, *size) {
            count += 1;
            bytes += size;
        } else {
            match remove(path) {
                Ok(()) => removed += 1,
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                Err(error) => {
                    count += 1;
                    bytes += size;
                    first_error
                        .get_or_insert_with(|| CacheError::Invalid(fs_error(error, syscall, path)));
                }
            }
        }
    }
    (count, bytes, removed)
}

// @topic disk-cache-envelope
/// Enforce 2 GiB LRU cap over `engine-store/` (`.alst.zst`, `.v8.gz`, `.json.gz`),
/// immediately delete obsolete `.json` legacy stores and dead-PID `.tmp` files,
/// and keep at most 8 bundles of either kind.
pub fn prune_cache(
    layout: &CacheLayout,
    max_engine_bytes: Option<u64>,
    max_bundle_entries: Option<usize>,
    stats: Option<&CacheRunStats>,
) -> Result<PruneStats, CacheError> {
    let Some(cache_root) = layout.cache_root.as_ref().filter(|_| layout.enabled) else {
        return Ok(PruneStats::default());
    };
    let limit = |name: &str| -> Option<u64> {
        let value = std::env::var(name).ok()?;
        let value = value.trim();
        value
            .bytes()
            .all(|b| b.is_ascii_digit())
            .then(|| value.parse().ok())
            .flatten()
    };
    let max_bytes = max_engine_bytes
        .or_else(|| limit("ARCHLENS_CACHE_MAX_BYTES"))
        .unwrap_or(DEFAULT_MAX_ENGINE_BYTES);
    let max_bundles = max_bundle_entries
        .or_else(|| limit("ARCHLENS_BUNDLE_MAX_ENTRIES").map(|n| n as usize))
        .unwrap_or(DEFAULT_MAX_BUNDLE_ENTRIES);

    let none = HashSet::new();
    let mut inv = scan_cache(cache_root, true);
    let mut out = PruneStats::default();
    let mut first_error = inv.first_error.take();
    for dir in &inv.content_dirs {
        out.pruned_temp_entries += clean_orphan_temps(cache_root, dir, |error, syscall, path| {
            first_error.get_or_insert_with(|| CacheError::Invalid(fs_error(error, syscall, path)));
        });
    }
    for (dir, size, _) in &mut inv.bundles {
        let removed = clean_orphan_temps(cache_root, dir, |error, syscall, path| {
            first_error.get_or_insert_with(|| CacheError::Invalid(fs_error(error, syscall, path)));
        });
        if removed > 0 {
            out.pruned_temp_entries += removed;
            *size = dir_byte_size(dir, &mut first_error);
        }
    }
    for dir in &inv.bundle_temps {
        let name = dir.file_name().unwrap_or_default().to_string_lossy();
        let owner = name
            .trim_start_matches(".tmp-")
            .trim_start_matches("old-")
            .split('-')
            .next()
            .and_then(|pid| pid.parse::<u32>().ok());
        if owner.is_some_and(|pid| !is_pid_alive(pid))
            && dir
                .parent()
                .is_some_and(|p| real_dirs_under_cache(cache_root, p))
            && fs::symlink_metadata(dir).is_ok_and(|m| !m.is_symlink())
            && remove_entry(cache_root, dir).is_ok()
        {
            out.pruned_temp_entries += 1;
        }
    }
    for path in &inv.legacy_stores {
        match remove_if_inside_cache(cache_root, path, false) {
            Ok(()) => out.pruned_stores += 1,
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => {
                first_error
                    .get_or_insert_with(|| CacheError::Invalid(fs_error(error, "unlink", path)));
            }
        }
    }
    let (engine_count, engine_bytes, stores) = evict(
        inv.stores,
        stats.map_or(&none, |s| &s.active_store_files),
        |_, bytes, size| bytes + size <= max_bytes,
        |path| remove_if_inside_cache(cache_root, path, false),
        "unlink",
        &mut first_error,
    );
    let (bundle_count, bundle_bytes, bundles) = evict(
        inv.bundles,
        stats.map_or(&none, |s| &s.active_bundle_dirs),
        |count, _, _| count < max_bundles,
        |path| remove_if_inside_cache(cache_root, path, true),
        "rm",
        &mut first_error,
    );
    // Fails, and so keeps, any directory that still holds something.
    for dir in &inv.content_dirs {
        if real_dirs_under_cache(cache_root, dir) {
            let _ = fs::remove_dir(dir);
        }
    }
    if let Some(error) = first_error {
        return Err(error);
    }
    out.engine_count = engine_count;
    out.bundle_count = bundle_count;
    out.pruned_stores += stores;
    out.pruned_bundles = bundles;
    out.total_bytes = engine_bytes + bundle_bytes;
    Ok(out)
}
