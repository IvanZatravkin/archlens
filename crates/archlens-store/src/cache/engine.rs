use std::collections::{BTreeMap, HashSet};
use std::path::Path;

use archlens_engine::sha256_hex;
use archlens_types::EngineSnapshot;
use archlens_types::rust::RustCrateTree;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::envelope::{decode_alst, encode_alst};
use super::files::{atomic_write_bytes, read_regular_file, touch_mtime};
use super::layout::{CacheError, CacheLayout, CacheRunStats, check_cache_subdir};

// @topic disk-cache-envelope
/// Compute the deterministic Rust crate-tree cache key over `.rs` and `Cargo.toml` files + inventory.
pub fn rust_crate_tree_cache_key(files: &BTreeMap<String, String>, inventory: &[String]) -> String {
    let mut h = Sha256::new();
    h.update(b"rust-crate-tree/1\0");
    for (p, text) in files {
        let lower = p.to_ascii_lowercase();
        if lower.ends_with(".rs") || p == "Cargo.toml" || p.ends_with("/Cargo.toml") {
            h.update(b"f\0");
            h.update(p.as_bytes());
            h.update(b"\0");
            h.update(text.as_bytes());
            h.update(b"\0");
        }
    }
    let mut rust_inv: Vec<&str> = inventory
        .iter()
        .filter(|p| {
            let lower = p.to_ascii_lowercase();
            (lower.ends_with(".rs") || *p == "Cargo.toml" || p.ends_with("/Cargo.toml"))
                && !files.contains_key(*p)
        })
        .map(String::as_str)
        .collect();
    rust_inv.sort();
    for p in rust_inv {
        h.update(b"u\0");
        h.update(p.as_bytes());
        h.update(b"\0");
    }
    hex::encode(h.finalize())[..32].to_string()
}

// @topic disk-cache-envelope
/// Envelope for cached `"rust-crate-tree"` storing every probed non-`.rs` path state
/// (`absent`, `uncaptured`, or `captured`) per `docs/rust-port.md`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CachedRustCrateTree {
    pub tree: RustCrateTree,
    /// `(repo_relative_path, "absent" | "uncaptured" | "captured")`
    pub extra_path_states: Vec<(String, String)>,
}

// @topic disk-cache-envelope
pub fn path_state_in_snapshot(
    path: &str,
    files: &BTreeMap<String, String>,
    inventory_set: &HashSet<&str>,
) -> &'static str {
    if files.contains_key(path) {
        "captured"
    } else if inventory_set.contains(path) {
        "uncaptured"
    } else {
        "absent"
    }
}

// @topic disk-cache-envelope
/// Collect probed non-`.rs` path states from a `RustCrateTree` (module files and limit paths).
pub fn collect_rust_extra_path_states(
    tree: &RustCrateTree,
    files: &BTreeMap<String, String>,
    inventory: &[String],
) -> Vec<(String, String)> {
    let inv_set: HashSet<&str> = inventory.iter().map(String::as_str).collect();
    let mut probed: BTreeMap<String, String> = BTreeMap::new();
    for m in &tree.modules {
        if !m.file.to_ascii_lowercase().ends_with(".rs") {
            probed.insert(
                m.file.clone(),
                path_state_in_snapshot(&m.file, files, &inv_set).to_string(),
            );
        }
    }
    for l in &tree.limits {
        if !l.file.to_ascii_lowercase().ends_with(".rs")
            && l.file != "Cargo.toml"
            && !l.file.ends_with("/Cargo.toml")
        {
            probed.insert(
                l.file.clone(),
                path_state_in_snapshot(&l.file, files, &inv_set).to_string(),
            );
        }
    }
    probed.into_iter().collect()
}

// @topic disk-cache-envelope
pub fn read_cached_rust_crate_tree(
    layout: &CacheLayout,
    files: &BTreeMap<String, String>,
    inventory: &[String],
    stats: Option<&mut CacheRunStats>,
) -> Option<RustCrateTree> {
    if !layout.enabled {
        return None;
    }
    let dir = safe_engine_dir(layout)?;
    let key = rust_crate_tree_cache_key(files, inventory);
    let path = dir.join(format!("rust-{key}.alst.zst"));
    let bytes = match read_regular_file(&path) {
        Some(b) => b,
        None => {
            if let Some(s) = stats {
                s.store_misses += 1;
            }
            return None;
        }
    };
    let env: CachedRustCrateTree = match decode_alst(&bytes, &layout.producer) {
        Ok(v) => v,
        Err(_) => {
            // Fail closed on corruption / producer mismatch.
            if let Some(s) = stats {
                s.store_misses += 1;
            }
            return None;
        }
    };
    let inv_set: HashSet<&str> = inventory.iter().map(String::as_str).collect();
    for (p, expected_state) in &env.extra_path_states {
        if path_state_in_snapshot(p, files, &inv_set) != expected_state.as_str() {
            if let Some(s) = stats {
                s.store_misses += 1;
            }
            return None;
        }
    }
    touch_mtime(&path);
    if let Some(s) = stats {
        s.store_hits += 1;
        s.active_store_files.insert(path);
    }
    Some(env.tree)
}

// @topic disk-cache-envelope
pub fn write_cached_rust_crate_tree(
    layout: &CacheLayout,
    files: &BTreeMap<String, String>,
    inventory: &[String],
    tree: &RustCrateTree,
    extra_probed_paths: &[String],
    stats: Option<&mut CacheRunStats>,
) -> Result<(), CacheError> {
    if !layout.enabled {
        return Ok(());
    }
    let Some(dir) = safe_engine_dir(layout) else {
        return Ok(());
    };
    let key = rust_crate_tree_cache_key(files, inventory);
    let path = dir.join(format!("rust-{key}.alst.zst"));
    let inv_set: HashSet<&str> = inventory.iter().map(String::as_str).collect();
    let mut states_map: BTreeMap<String, String> =
        collect_rust_extra_path_states(tree, files, inventory)
            .into_iter()
            .collect();
    for p in extra_probed_paths {
        if !p.to_ascii_lowercase().ends_with(".rs") {
            states_map.insert(
                p.clone(),
                path_state_in_snapshot(p, files, &inv_set).to_string(),
            );
        }
    }
    let env = CachedRustCrateTree {
        tree: tree.clone(),
        extra_path_states: states_map.into_iter().collect(),
    };
    let bytes = encode_alst(&env, &layout.producer)?;
    atomic_write_bytes(layout.cache_root.as_deref(), &path, &bytes)?;
    if let Some(s) = stats {
        s.store_writes += 1;
        s.active_store_files.insert(path);
    }
    Ok(())
}

// @topic disk-cache-envelope
/// Generic `"ts-store"` (or any named store entry) cache read/write under `engine-store/<contentId>/`.
pub fn ts_store_cache_key(snap: &EngineSnapshot, tsconfig: Option<&str>) -> String {
    let raw = format!(
        "ts-store/1\0{}\0{}",
        snap.fingerprint,
        tsconfig.unwrap_or("")
    );
    sha256_hex(&raw)[..32].to_string()
}

// @topic disk-cache-envelope
pub fn read_cached_store<T: for<'de> Deserialize<'de>>(
    layout: &CacheLayout,
    key: &str,
    stats: Option<&mut CacheRunStats>,
) -> Option<T> {
    if !layout.enabled {
        return None;
    }
    let dir = safe_engine_dir(layout)?;
    let path = dir.join(format!("{key}.alst.zst"));
    let bytes = match read_regular_file(&path) {
        Some(b) => b,
        None => {
            if let Some(s) = stats {
                s.store_misses += 1;
            }
            return None;
        }
    };
    match decode_alst(&bytes, &layout.producer) {
        Ok(val) => {
            touch_mtime(&path);
            if let Some(s) = stats {
                s.store_hits += 1;
                s.active_store_files.insert(path);
            }
            Some(val)
        }
        Err(_) => {
            if let Some(s) = stats {
                s.store_misses += 1;
            }
            None
        }
    }
}

// @topic disk-cache-envelope
pub fn write_cached_store<T: Serialize>(
    layout: &CacheLayout,
    key: &str,
    value: &T,
    stats: Option<&mut CacheRunStats>,
) -> Result<(), CacheError> {
    if !layout.enabled {
        return Ok(());
    }
    let Some(dir) = safe_engine_dir(layout) else {
        return Ok(());
    };
    let path = dir.join(format!("{key}.alst.zst"));
    let bytes = encode_alst(value, &layout.producer)?;
    atomic_write_bytes(layout.cache_root.as_deref(), &path, &bytes)?;
    if let Some(s) = stats {
        s.store_writes += 1;
        s.active_store_files.insert(path);
    }
    Ok(())
}

/// Returns `layout.engine_dir` only when it stays strictly below `layout.cache_root` with no
/// symlinked or non-directory existing segment on the path.
pub(super) fn safe_engine_dir(layout: &CacheLayout) -> Option<&Path> {
    if !layout.enabled {
        return None;
    }
    let root = layout.cache_root.as_deref()?;
    let dir = layout.engine_dir.as_deref()?;
    check_cache_subdir(root, dir).ok()?;
    Some(dir)
}
