use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use archlens_core::{Analysis, UserConfig};
use archlens_engine::sha256_hex;
use archlens_types::Snapshot;
use serde::Serialize;
use serde_json::Value;

use super::engine::safe_engine_dir;
use super::envelope::{decode_alst, encode_alst};
use super::files::{atomic_write_bytes, touch_mtime};
use super::layout::{CacheError, CacheLayout, CacheRunStats};

// @topic disk-cache-envelope
/// What the `History analysis cache:` line counts.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct HistoryCacheStats {
    pub hits: u32,
    pub misses: u32,
    pub invalid: u32,
}

/// Where the analysis of one commit is kept. Label and revision are not part of the key: they are
/// set from the snapshot after reading.
pub(super) fn history_entry(
    layout: &CacheLayout,
    snapshot: &Snapshot,
    config: &UserConfig,
) -> Option<PathBuf> {
    #[derive(Serialize)]
    struct Key<'a> {
        version: &'a str,
        config: &'a Value,
        files: &'a BTreeMap<String, String>,
        scope: &'a str,
        scope_note: Option<&'a str>,
        inventory: Option<&'a [String]>,
    }
    let dir = safe_engine_dir(layout)?;
    let key = serde_json::to_vec(&Key {
        version: "history-analysis/1",
        config: config.written(),
        files: &snapshot.files,
        scope: &snapshot.scope,
        scope_note: snapshot.scope_note.as_deref(),
        inventory: snapshot.inventory.as_deref(),
    })
    .ok()?;
    let digest = sha256_hex(&key);
    Some(dir.join(format!("history-{digest}.alst.zst")))
}

// @topic disk-cache-envelope
/// The cached analysis of a commit. An entry that cannot be used counts as invalid and as a miss.
pub fn read_history_analysis(
    layout: &CacheLayout,
    snapshot: &Snapshot,
    config: &UserConfig,
    stats: &mut HistoryCacheStats,
    run: &mut CacheRunStats,
) -> Option<Analysis> {
    let path = history_entry(layout, snapshot, config)?;
    let found = fs::symlink_metadata(&path).ok().and_then(|meta| {
        // A link to nothing is as good as no entry.
        if meta.is_symlink() && !path.exists() {
            return None;
        }
        Some(
            meta.is_file()
                .then(|| fs::read(&path).ok())
                .flatten()
                .and_then(|bytes| decode_alst::<Analysis>(&bytes, &layout.producer).ok()),
        )
    });
    let Some(Some(mut analysis)) = found else {
        stats.invalid += u32::from(found.is_some());
        stats.misses += 1;
        return None;
    };
    touch_mtime(&path);
    stats.hits += 1;
    run.active_store_files.insert(path);
    analysis.label = snapshot.label.clone();
    analysis.revision = snapshot.revision.clone();
    Some(analysis)
}

// @topic disk-cache-envelope
pub fn write_history_analysis(
    layout: &CacheLayout,
    snapshot: &Snapshot,
    config: &UserConfig,
    analysis: &Analysis,
    run: &mut CacheRunStats,
) -> Result<(), CacheError> {
    let Some(path) = history_entry(layout, snapshot, config) else {
        return Ok(());
    };
    let bytes = encode_alst(analysis, &layout.producer)?;
    atomic_write_bytes(layout.cache_root.as_deref(), &path, &bytes)?;
    run.store_writes += 1;
    run.active_store_files.insert(path);
    Ok(())
}
