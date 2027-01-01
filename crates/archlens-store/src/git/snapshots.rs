use std::collections::BTreeMap;
use std::path::Path;

use archlens_engine::path_selected;
use archlens_types::snapshot::{CapturedEntry, Config, Snapshot};

use super::GitCaptureError;
use super::entries::{
    DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_FILES, DEFAULT_MAX_TOTAL_BYTES, MISSING_SOURCE_BLOB,
    assert_safe_path, classify_entry, decode_utf8_no_nul, is_source_or_config,
};
use super::process::{batch_read_blobs, batch_read_blobs_if_large, run_readonly_git};
use super::revisions::resolve_revision;

// @topic git-revision-capture
/// Read JS/TS source and config files from a Git revision (`src/core/snapshots.ts:readGit`).
pub fn read_git(repo: &Path, rev: &str, config: &Config) -> Result<Snapshot, GitCaptureError> {
    let revision = resolve_revision(repo, rev)?;
    let raw = run_readonly_git(repo, &["ls-tree", "-r", "-z", "-l", &revision], None)?;
    let mut inventory = Vec::new();
    let mut selected: Vec<(String, String, Option<u64>)> = Vec::new();
    let max_file = config.max_file_bytes.unwrap_or(DEFAULT_MAX_FILE_BYTES);
    let max_files = config.max_files.unwrap_or(DEFAULT_MAX_FILES);
    let max_total = config.max_total_bytes.unwrap_or(DEFAULT_MAX_TOTAL_BYTES);

    for rec in raw.split(|&b| b == 0).filter(|r| !r.is_empty()) {
        let tab = rec
            .iter()
            .position(|&b| b == b'\t')
            .ok_or_else(|| GitCaptureError::Git("Malformed ls-tree record".into()))?;
        let meta = String::from_utf8_lossy(&rec[..tab]);
        let mut parts = meta.split_whitespace();
        let mode = parts.next().unwrap_or("");
        let kind = parts.next().unwrap_or("");
        let oid = parts.next().unwrap_or("");
        let size = parts.next().unwrap_or("").parse::<u64>().ok();
        let file = String::from_utf8_lossy(&rec[tab + 1..]).to_string();
        inventory.push(file.clone());
        if kind == "blob"
            && mode != "120000"
            && is_source_or_config(&file)
            && path_selected(&file, config)
        {
            selected.push((file, oid.to_string(), size));
        }
    }

    if selected.iter().any(|(_, _, size)| size.is_none()) {
        return Err(GitCaptureError::Invalid(MISSING_SOURCE_BLOB.into()));
    }
    if selected.len() > max_files {
        return Err(GitCaptureError::Invalid(format!(
            "Snapshot exceeds maxFiles ({})",
            selected.len()
        )));
    }
    if let Some((file, ..)) = selected.iter().find(|(_, _, size)| *size > Some(max_file)) {
        return Err(GitCaptureError::Invalid(format!(
            "Source exceeds maxFileBytes: {file}"
        )));
    }
    let total: u64 = selected.iter().filter_map(|(_, _, size)| *size).sum();
    if total > max_total {
        return Err(GitCaptureError::Invalid(format!(
            "Snapshot source exceeds byte budget ({total})"
        )));
    }
    for (file, ..) in &selected {
        assert_safe_path(file)?;
    }

    let reqs: Vec<(&str, u64)> = selected
        .iter()
        .map(|(_, oid, size)| (oid.as_str(), size.unwrap_or(0)))
        .collect();
    let payloads = batch_read_blobs(repo, &reqs, "Invalid cat-file batch response")?;
    let mut files = BTreeMap::new();
    for ((file, _, _), bytes) in selected.into_iter().zip(payloads) {
        files.insert(file, String::from_utf8_lossy(&bytes).to_string());
    }

    Ok(Snapshot {
        label: rev.to_string(),
        revision: Some(revision.clone()),
        files,
        scope: "repository".to_string(),
        scope_note: Some(format!(
            "Tracked JS/TS plus compiler configuration at {revision}; symlinks and submodules not followed."
        )),
        inventory: Some(inventory),
        entries: Vec::new(),
        directories: Vec::new(),
        links: BTreeMap::new(),
        root: None,
    })
}

// @topic git-revision-capture
/// Full tracked inventory + bounded inert UTF-8 text from immutable Git objects (`src/review/snapshot.ts:readReviewGit`).
pub fn read_review_git(
    repo: &Path,
    rev: &str,
    config: &Config,
) -> Result<Snapshot, GitCaptureError> {
    let revision = resolve_revision(repo, rev)?;
    let raw = run_readonly_git(repo, &["ls-tree", "-r", "-z", "-l", &revision], None)?;
    let mut entries: Vec<CapturedEntry> = Vec::new();
    let mut chosen_indices: Vec<usize> = Vec::new();
    let max_files = config.max_files.unwrap_or(DEFAULT_MAX_FILES);
    let max_total = config.max_total_bytes.unwrap_or(DEFAULT_MAX_TOTAL_BYTES);

    for rec in raw.split(|&b| b == 0).filter(|r| !r.is_empty()) {
        let tab = rec
            .iter()
            .position(|&b| b == b'\t')
            .ok_or_else(|| GitCaptureError::Git("Malformed ls-tree record".into()))?;
        let meta = String::from_utf8_lossy(&rec[..tab]);
        let mut parts = meta.split_whitespace();
        let mode = parts.next().unwrap_or("").to_string();
        let kind = parts.next().unwrap_or("");
        let oid = parts.next().unwrap_or("").to_string();
        let size_str = parts.next().unwrap_or("");
        let file = String::from_utf8_lossy(&rec[tab + 1..]).to_string();
        assert_safe_path(&file)?;
        let size = size_str.parse::<u64>().ok();
        let eff_size = if kind == "commit" {
            0
        } else {
            size.unwrap_or(0)
        };
        let availability = classify_entry(&file, &mode, eff_size, config).to_string();
        let idx = entries.len();
        if availability == "embedded" {
            if size.is_none() {
                return Err(GitCaptureError::Invalid(
                    "Missing local Git object; automatic fetch is disabled.".into(),
                ));
            }
            chosen_indices.push(idx);
        }
        entries.push(CapturedEntry {
            path: file,
            oid: Some(oid),
            size,
            mode: Some(mode),
            availability,
        });
    }

    if chosen_indices.len() > max_files {
        return Err(GitCaptureError::Invalid(
            "Text capture exceeds maxFiles; inventory is not silently truncated.".into(),
        ));
    }
    let total: u64 = chosen_indices
        .iter()
        .map(|&idx| entries[idx].size.unwrap_or(0))
        .sum();
    if total > max_total {
        return Err(GitCaptureError::Invalid(
            "Text capture exceeds maxTotalBytes; supply explicit limits/exclusions.".into(),
        ));
    }

    let reqs: Vec<(&str, u64)> = chosen_indices
        .iter()
        .map(|&idx| {
            (
                entries[idx].oid.as_deref().unwrap_or(""),
                entries[idx].size.unwrap_or(0),
            )
        })
        .collect();
    let payloads = batch_read_blobs_if_large(repo, &reqs, "Invalid Git batch response")?;
    let mut files = BTreeMap::new();
    for (idx, bytes) in chosen_indices.into_iter().zip(payloads) {
        if let Some(text) = decode_utf8_no_nul(&bytes) {
            files.insert(entries[idx].path.clone(), text);
        } else {
            entries[idx].availability = "binary".to_string();
        }
    }

    let inventory: Vec<String> = entries.iter().map(|e| e.path.clone()).collect();
    Ok(Snapshot {
        label: rev.to_string(),
        revision: Some(revision),
        files,
        scope: "repository".to_string(),
        scope_note: Some(
            "All tracked paths inventoried; bounded UTF-8 text embedded. Binary, excluded, oversized, symlink and submodule entries remain visible. No target code executed.".to_string(),
        ),
        inventory: Some(inventory),
        entries,
        directories: Vec::new(),
        links: BTreeMap::new(),
        root: None,
    })
}
