use archlens_types::languages::is_secret_env_file;
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use archlens_core::js::{locale_compare, path_resolve};
use archlens_engine::sha256_hex;
use archlens_engine::{path_excluded, path_selected};
use archlens_types::snapshot::{CapturedEntry, Config, Snapshot};

use super::entries::{
    DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_FILES, DEFAULT_MAX_TOTAL_BYTES, classify_entry,
    decode_utf8_no_nul, fs_error, is_source_or_config,
};
use super::revisions::{git_top_level, merge_base, renamed_paths};
use super::snapshots::read_review_git;
use super::{CapturedPair, GitCaptureError, run_readonly_git};

/// A directory's entries in the order Node lists them after `localeCompare`, each with its path as
/// Node spells it: a name that is not UTF-8 is replaced, so reading it then fails as in Node.
fn list_directory(dir: &Path) -> Result<Vec<(String, PathBuf, fs::FileType)>, GitCaptureError> {
    let scan = |e| fs_error(e, "scandir", dir);
    let mut entries = Vec::new();
    for entry in fs::read_dir(dir).map_err(scan)? {
        let entry = entry.map_err(scan)?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = dir.join(&name);
        entries.push((name, path, entry.file_type().map_err(scan)?));
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    entries.sort_by(|a, b| locale_compare(&a.0, &b.0));
    Ok(entries)
}

fn absolute_root(root: &Path) -> Result<PathBuf, GitCaptureError> {
    let cwd = std::env::current_dir()?;
    Ok(path_resolve(&cwd.to_string_lossy(), &[&root.to_string_lossy()]).into())
}

fn relative_path(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

// @topic git-revision-capture
/// Capture a working directory snapshot (never follows symlinks; skips `.git`, `node_modules`, Cargo `target/`).
pub fn read_review_directory(
    root: &Path,
    label: &str,
    config: &Config,
) -> Result<Snapshot, GitCaptureError> {
    let root = absolute_root(root)?;
    let mut entries = Vec::new();
    let mut files = BTreeMap::new();
    let mut bytes_total: u64 = 0;
    let max_file = config.max_file_bytes.unwrap_or(DEFAULT_MAX_FILE_BYTES);
    let max_files = config.max_files.unwrap_or(DEFAULT_MAX_FILES);
    let max_total = config.max_total_bytes.unwrap_or(DEFAULT_MAX_TOTAL_BYTES);
    let mut pending: Vec<_> = list_directory(&root)?.into_iter().rev().collect();
    // Depth first: a directory's entries are taken before its later siblings.
    while let Some((name, path, kind)) = pending.pop() {
        if kind.is_dir() {
            let build_output = name == "target"
                && path
                    .parent()
                    .is_some_and(|dir| dir.join("Cargo.toml").exists());
            if name != ".git" && name != "node_modules" && !build_output {
                pending.extend(list_directory(&path)?.into_iter().rev());
            }
            continue;
        }
        let rel = relative_path(&root, &path);
        let meta = fs::symlink_metadata(&path).map_err(|e| fs_error(e, "lstat", &path))?;
        let mode = if kind.is_symlink() {
            "120000"
        } else {
            "100644"
        };
        let size = meta.len();
        let mut availability = classify_entry(&rel, mode, size, config).to_string();
        let mut oid = None;
        // A `.env` file is hashed, never kept: without an id its change would not show.
        let secret = availability == "excluded" && is_secret_env_file(&rel);
        if (availability == "embedded" || availability == "binary" || secret) && size <= max_file {
            let raw = fs::read(&path).map_err(|e| fs_error(e, "open", &path))?;
            oid = Some(sha256_hex(&raw));
            if availability == "embedded" {
                if let Some(text) = decode_utf8_no_nul(&raw) {
                    bytes_total += raw.len() as u64;
                    files.insert(rel.clone(), text);
                } else {
                    availability = "binary".to_string();
                }
            }
        }
        entries.push(CapturedEntry {
            path: rel,
            oid,
            size: Some(size),
            mode: Some(mode.to_string()),
            availability,
        });
        if entries.len() > max_files || bytes_total > max_total {
            return Err(GitCaptureError::Invalid(
                "Directory snapshot exceeds configured capture limits".into(),
            ));
        }
    }

    let inventory: Vec<String> = entries.iter().map(|e| e.path.clone()).collect();
    Ok(Snapshot {
        label: label.to_string(),
        revision: None,
        files,
        scope: "subset".to_string(),
        scope_note: Some(
            "Directory input, not a verified full Git snapshot. .git, node_modules and Cargo target/ not traversed; symlinks not followed.".to_string(),
        ),
        inventory: Some(inventory),
        entries,
        directories: Vec::new(),
        links: BTreeMap::new(),
        root: None,
    })
}

// @topic git-revision-capture
/// Capture JS/TS + config files from a directory (`src/core/snapshots.ts:readDirectory`).
pub fn read_directory(
    root: &Path,
    label: &str,
    config: &Config,
) -> Result<Snapshot, GitCaptureError> {
    let root = absolute_root(root)?;
    let mut files = BTreeMap::new();
    let mut inventory = Vec::new();
    let mut listed = HashSet::new();
    let mut bytes_total: u64 = 0;
    let max_file = config.max_file_bytes.unwrap_or(DEFAULT_MAX_FILE_BYTES);
    let max_files = config.max_files.unwrap_or(DEFAULT_MAX_FILES);
    let max_total = config.max_total_bytes.unwrap_or(DEFAULT_MAX_TOTAL_BYTES);
    let mut pending: Vec<_> = list_directory(&root)?.into_iter().rev().collect();
    while let Some((name, path, kind)) = pending.pop() {
        let rel = relative_path(&root, &path);
        if (rel == "pnpm-workspace.yaml" || kind.is_file()) && listed.insert(rel.clone()) {
            inventory.push(rel.clone());
        }
        if kind.is_dir() {
            let build_output = name == "target"
                && path
                    .parent()
                    .is_some_and(|dir| dir.join("Cargo.toml").exists());
            if !path_excluded(&rel, config)
                && !path_excluded(&format!("{rel}/"), config)
                && !build_output
            {
                pending.extend(list_directory(&path)?.into_iter().rev());
            }
        } else if kind.is_file() && is_source_or_config(&rel) && path_selected(&rel, config) {
            let size = fs::metadata(&path)
                .map_err(|e| fs_error(e, "stat", &path))?
                .len();
            if size > max_file {
                return Err(GitCaptureError::Invalid(format!(
                    "Source exceeds maxFileBytes: {rel}"
                )));
            }
            bytes_total += size;
            if bytes_total > max_total {
                return Err(GitCaptureError::Invalid(
                    "Snapshot exceeds total byte budget".into(),
                ));
            }
            if files.len() >= max_files {
                return Err(GitCaptureError::Invalid("Snapshot exceeds maxFiles".into()));
            }
            let raw = fs::read(&path).map_err(|e| fs_error(e, "open", &path))?;
            files.insert(rel, String::from_utf8_lossy(&raw).into_owned());
        }
    }

    Ok(Snapshot {
        label: label.to_string(),
        revision: None,
        files,
        scope: "subset".to_string(),
        scope_note: Some(
            "Directory snapshot; not a verified full Git checkout. Symlinks are not followed."
                .to_string(),
        ),
        inventory: Some(inventory),
        entries: Vec::new(),
        directories: Vec::new(),
        links: BTreeMap::new(),
        root: None,
    })
}

// @topic git-revision-capture
/// Each side is labelled with the revision as given here (`src/cli/capture.ts`).
pub fn capture_git_revisions(
    repo: &Path,
    base_ref: Option<&str>,
    head_ref: Option<&str>,
    use_merge_base: bool,
    config: &Config,
) -> Result<CapturedPair, GitCaptureError> {
    let head_ref = head_ref.unwrap_or("HEAD");
    let head = read_review_git(repo, head_ref, config)?;
    let Some(base_ref) = base_ref.filter(|r| !r.is_empty()) else {
        return Ok(CapturedPair {
            base: head.clone(),
            head,
            renames: BTreeMap::new(),
        });
    };
    let base = if use_merge_base {
        read_review_git(repo, &merge_base(repo, base_ref, head_ref)?, config)?
    } else {
        read_review_git(repo, base_ref, config)?
    };
    let root = git_top_level(repo).ok_or_else(|| {
        GitCaptureError::Invalid("Cannot locate the Git checkout for review renames".into())
    })?;
    let renames = renamed_paths(
        &root,
        base.revision.as_deref().unwrap_or_default(),
        head.revision.as_deref().unwrap_or_default(),
    )?;
    let renames = project_renames(repo, renames)?;
    Ok(CapturedPair {
        base,
        head,
        renames,
    })
}

fn project_renames(
    repo: &Path,
    renames: BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>, GitCaptureError> {
    let prefix = git_prefix(repo)?;
    if prefix.is_empty() {
        return Ok(renames);
    }
    Ok(renames
        .into_iter()
        .filter_map(|(new, old)| {
            let new = new.strip_prefix(&prefix)?.to_string();
            let old = old.strip_prefix(&prefix).unwrap_or(&old).to_string();
            Some((new, old))
        })
        .collect())
}

// @topic git-revision-capture
pub fn git_prefix(repo: &Path) -> Result<String, GitCaptureError> {
    let prefix = run_readonly_git(repo, &["rev-parse", "--show-prefix"], None)?;
    Ok(String::from_utf8_lossy(&prefix)
        .trim_end_matches('\n')
        .to_string())
}
