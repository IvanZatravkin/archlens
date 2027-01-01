use std::fs;
use std::path::Path;

use archlens_engine::sha256_hex;
use serde::{Deserialize, Serialize};

use super::bundles::bundle_entry;
use super::containment::clean_orphan_temps;
use super::files::atomic_write_bytes;
use super::layout::{CacheError, CacheLayout, CacheRunStats, MAX_FACTS_CACHE_BYTES};

#[derive(Serialize, Deserialize)]
struct FactsEnvelope {
    version: u32,
    key: String,
    text: String,
    sha256: String,
}

fn facts_text(path: &Path, key: &str) -> Option<String> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_FACTS_CACHE_BYTES as u64 {
        return None;
    }
    let env: FactsEnvelope = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    (env.version == 1 && env.key == key && sha256_hex(&env.text) == env.sha256).then_some(env.text)
}

// @topic disk-cache-envelope
pub fn read_cached_facts(
    layout: &CacheLayout,
    key: &str,
    stats: Option<&mut CacheRunStats>,
) -> Option<String> {
    let dir = bundle_entry(layout, key)?;
    let text = facts_text(&dir.join("facts.json"), key);
    if let Some(s) = stats {
        if text.is_some() {
            s.facts_hits += 1;
            s.active_bundle_dirs.insert(dir);
        } else {
            s.facts_misses += 1;
        }
    }
    text
}

// @topic disk-cache-envelope
pub fn write_cached_facts(
    layout: &CacheLayout,
    key: &str,
    text: &str,
    stats: Option<&mut CacheRunStats>,
) -> Result<bool, CacheError> {
    let Some(dir) = bundle_entry(layout, key) else {
        return Ok(false);
    };
    let env = FactsEnvelope {
        version: 1,
        key: key.to_string(),
        text: text.to_string(),
        sha256: sha256_hex(text),
    };
    let payload = serde_json::to_vec(&env)
        .map_err(|e| CacheError::Invalid(format!("serialize facts envelope: {e}")))?;
    if payload.len() > MAX_FACTS_CACHE_BYTES {
        return Ok(false);
    }
    let created = !dir.exists();
    if let Some(root) = layout.cache_root.as_deref() {
        let _ = clean_orphan_temps(root, &dir, |_, _, _| {});
    }
    atomic_write_bytes(
        layout.cache_root.as_deref(),
        &dir.join("facts.json"),
        &payload,
    )?;
    if let Some(s) = stats {
        // A new entry counts as a written bundle, which is what makes the run prune.
        s.bundle_writes += usize::from(created);
        s.active_bundle_dirs.insert(dir);
    }
    Ok(true)
}
