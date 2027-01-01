use std::fs;
use std::path::PathBuf;

use archlens_core::ReviewViewsData;

use crate::review_store::read_review_report;
use crate::review_writer::write_review_tree;

use super::containment::{clean_orphan_temps, remove_entry, remove_if_inside_cache};
use super::envelope::{decode_alst, encode_alst};
use super::files::{atomic_write_bytes, next_nonce, read_regular_file, touch_mtime};
use super::layout::{
    CacheError, CacheLayout, CacheRunStats, REVIEW_KIND, assert_cache_outside_roots,
    check_cache_subdir,
};

/// The directory of one bundle, unless the key is not one [`bundle_cache_key`] makes or the
/// directory would leave the cache for an analysed root.
fn entry_in(layout: &CacheLayout, kind_dir: Option<PathBuf>, key: &str) -> Option<PathBuf> {
    let hex_key = key.len() == 64 && key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    let parent = kind_dir.filter(|_| layout.enabled && hex_key)?;
    if let Some(root) = layout.cache_root.as_deref() {
        check_cache_subdir(root, &parent).ok()?;
    }
    let dir = parent.join(key);
    let resolved = assert_cache_outside_roots(&dir, &layout.exclude_roots).ok()?;
    (resolved == dir).then_some(dir)
}

pub(super) fn bundle_entry(layout: &CacheLayout, key: &str) -> Option<PathBuf> {
    entry_in(layout, layout.bundle_dir.clone(), key)
}

pub(super) fn review_entry(layout: &CacheLayout, key: &str) -> Option<PathBuf> {
    let root = layout.cache_root.as_ref()?;
    let kind_dir = root.join(REVIEW_KIND).join(&layout.content_id);
    entry_in(layout, Some(kind_dir), key)
}

// @topic disk-cache-envelope
/// A cached review; an entry that is absent or fails its digests is a miss.
pub fn read_cached_review(
    layout: &CacheLayout,
    key: &str,
    stats: Option<&mut CacheRunStats>,
) -> Option<ReviewViewsData> {
    let dir = review_entry(layout, key)?;
    let data = read_review_report(&dir).ok().map(|stored| stored.data);
    if data.is_some() {
        touch_mtime(&dir);
    }
    if let Some(s) = stats {
        if data.is_some() {
            s.bundle_hits += 1;
            s.active_bundle_dirs.insert(dir);
        } else {
            s.bundle_misses += 1;
        }
    }
    data
}

// @topic disk-cache-envelope
/// Writes to a staging directory beside the entry, then swaps it in. The review is borrowed mutably
/// for [`write_review_tree`], which leaves it as it was.
pub fn write_cached_review(
    layout: &CacheLayout,
    key: &str,
    data: &mut ReviewViewsData,
    stats: Option<&mut CacheRunStats>,
) -> Result<(), CacheError> {
    let Some(cache_root) = layout.cache_root.as_deref() else {
        return Ok(());
    };
    let Some(dir) = review_entry(layout, key) else {
        return Ok(());
    };
    let Some(parent) = dir.parent() else {
        return Ok(());
    };
    fs::create_dir_all(parent)?;
    let staging = |kind: &str| {
        let nonce = next_nonce();
        parent.join(format!(".tmp-{kind}{}-{nonce}", std::process::id()))
    };
    let new = staging("");
    let swapped = write_review_tree(&new, data)
        .map_err(|error| CacheError::Invalid(error.to_string()))
        .and_then(|_| {
            if dir.exists() {
                let old = staging("old-");
                fs::rename(&dir, &old)?;
                remove_entry(cache_root, &old)?;
            }
            Ok(fs::rename(&new, &dir)?)
        });
    if let Err(error) = swapped {
        // Best effort: a staging directory left behind is removed by a later prune.
        let _ = remove_if_inside_cache(cache_root, &new, true);
        return Err(error);
    }
    if let Some(s) = stats {
        s.bundle_writes += 1;
        s.active_bundle_dirs.insert(dir);
    }
    Ok(())
}

// @topic disk-cache-envelope
/// Updates a cached bundle's LRU time and protects it from this run's prune.
pub fn touch_cached_bundle(layout: &CacheLayout, key: &str, stats: Option<&mut CacheRunStats>) {
    let Some(dir) = bundle_entry(layout, key) else {
        return;
    };
    touch_mtime(&dir);
    if let Some(s) = stats {
        s.active_bundle_dirs.insert(dir);
    }
}

// @topic disk-cache-envelope
/// Report bundle (`report-bundles/<contentId>/<key>/bundle.alst.zst`) and sidecar `facts.json`.
pub fn read_cached_bundle(
    layout: &CacheLayout,
    key: &str,
    stats: Option<&mut CacheRunStats>,
) -> Option<ReviewViewsData> {
    let dir = bundle_entry(layout, key)?;
    let data = read_regular_file(&dir.join("bundle.alst.zst"))
        .and_then(|bytes| decode_alst::<ReviewViewsData>(&bytes, &layout.producer).ok());
    if data.is_some() {
        touch_mtime(&dir);
    }
    if let Some(s) = stats {
        if data.is_some() {
            s.bundle_hits += 1;
            s.active_bundle_dirs.insert(dir);
        } else {
            s.bundle_misses += 1;
        }
    }
    data
}

// @topic disk-cache-envelope
pub fn write_cached_bundle(
    layout: &CacheLayout,
    key: &str,
    data: &ReviewViewsData,
    stats: Option<&mut CacheRunStats>,
) -> Result<(), CacheError> {
    let Some(dir) = bundle_entry(layout, key) else {
        return Ok(());
    };
    let bytes = encode_alst(data, &layout.producer)?;
    if let Some(root) = layout.cache_root.as_deref() {
        let _ = clean_orphan_temps(root, &dir, |_, _, _| {});
    }
    atomic_write_bytes(
        layout.cache_root.as_deref(),
        &dir.join("bundle.alst.zst"),
        &bytes,
    )?;
    if let Some(s) = stats {
        s.bundle_writes += 1;
        s.active_bundle_dirs.insert(dir);
    }
    Ok(())
}
