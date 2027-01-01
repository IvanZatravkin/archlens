use std::collections::{BTreeSet, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use archlens_core::js::path_resolve;
use archlens_engine::sha256_hex;
use sha2::{Digest, Sha256};
use thiserror::Error;

use crate::git::git_top_level;

pub const ALST_MAGIC: &[u8; 6] = b"ALST\0\x01";
pub const ALST_FORMAT_VERSION: &str = "al-store/1";
pub const MAX_STORE_UNCOMPRESSED_BYTES: usize = 512 * 1024 * 1024;
pub const MAX_FACTS_CACHE_BYTES: usize = 32 * 1024 * 1024;
pub const DEFAULT_MAX_ENGINE_BYTES: u64 = 2 * 1024 * 1024 * 1024; // 2 GiB
pub const DEFAULT_MAX_BUNDLE_ENTRIES: usize = 8;

/// A report bundle leaves out decisions, diagrams and change flows, so it has a kind of its own.
pub(super) const BUNDLE_KIND: &str = "report-bundles";
/// Complete review bundles, as folder trees; they share the cache root and its bundle limit.
pub(super) const REVIEW_KIND: &str = "review-bundles";
pub(super) const BUNDLE_KINDS: [&str; 2] = [BUNDLE_KIND, REVIEW_KIND];

// @topic disk-cache-envelope
#[derive(Debug, Error)]
pub enum CacheError {
    #[error("{0}")]
    Invalid(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

// @topic disk-cache-envelope
/// Deterministic producer identity digest (full 64-char hex SHA-256 and 24-char contentId).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProducerIdentity {
    pub full_sha256: [u8; 32],
    pub content_id: String,
    pub label: String,
}

impl ProducerIdentity {
    pub fn from_source_hash(source_hash: &str, tsrs_id: &str) -> Self {
        let label = format!("{ALST_FORMAT_VERSION}|src={source_hash}|{tsrs_id}");
        let full: [u8; 32] = Sha256::digest(label.as_bytes()).into();
        Self {
            full_sha256: full,
            content_id: hex::encode(full)[..24].to_string(),
            label,
        }
    }
}

// @topic disk-cache-envelope
#[derive(Clone, Debug)]
pub struct CacheLayout {
    pub enabled: bool,
    pub cache_root: Option<PathBuf>,
    pub content_id: String,
    pub producer: ProducerIdentity,
    pub engine_dir: Option<PathBuf>,
    pub bundle_dir: Option<PathBuf>,
    /// The analysed roots, which no cache entry may lie inside.
    pub exclude_roots: Vec<PathBuf>,
    /// What the command prints to stderr when the requested directory was not used.
    pub warning: Option<String>,
}

// @topic disk-cache-envelope
#[derive(Clone, Debug, Default)]
pub struct CacheRunStats {
    pub store_hits: usize,
    pub store_misses: usize,
    pub store_writes: usize,
    pub bundle_hits: usize,
    pub bundle_misses: usize,
    pub bundle_writes: usize,
    pub facts_hits: usize,
    pub facts_misses: usize,
    pub active_store_files: HashSet<PathBuf>,
    pub active_bundle_dirs: HashSet<PathBuf>,
    /// The run's prune result, for [`super::summary::format_cache_summary`].
    pub pruned: Option<PruneStats>,
}

// @topic disk-cache-envelope
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PruneStats {
    pub pruned_stores: usize,
    pub pruned_bundles: usize,
    pub pruned_temp_entries: usize,
    pub engine_count: usize,
    pub bundle_count: usize,
    pub total_bytes: u64,
}

pub(super) fn absolute(path: &Path) -> Result<PathBuf, CacheError> {
    let cwd = std::env::current_dir()?;
    Ok(path_resolve(&cwd.to_string_lossy(), &[&path.to_string_lossy()]).into())
}

// @topic disk-cache-envelope
/// Resolves symlinks along the deepest existing ancestor, so a directory that does not exist yet
/// cannot hide a target inside a repository.
pub fn resolve_cache_root(path: &Path) -> Result<PathBuf, CacheError> {
    resolve_with_ancestor(path)
}

fn resolve_with_ancestor(path: &Path) -> Result<PathBuf, CacheError> {
    let absolute = absolute(path)?;
    let mut cursor = absolute.as_path();
    let mut tail = Vec::new();
    while !cursor.exists() {
        let (Some(parent), Some(name)) = (cursor.parent(), cursor.file_name()) else {
            return Ok(absolute);
        };
        tail.push(name);
        cursor = parent;
    }
    let mut resolved = fs::canonicalize(cursor)?;
    resolved.extend(tail.iter().rev());
    Ok(resolved)
}

// @topic disk-cache-envelope
/// Refuses a cache or output directory that is, or lies inside, an analysed root, and returns the
/// directory with its symlinks resolved.
pub fn assert_cache_outside_roots(
    directory: &Path,
    analysed_roots: &[PathBuf],
) -> Result<PathBuf, CacheError> {
    let blank = |p: &Path| p.to_string_lossy().trim().is_empty();
    if blank(directory) {
        return Err(CacheError::Invalid(
            "Store cache directory must be a non-empty path.".into(),
        ));
    }
    if analysed_roots.is_empty() || analysed_roots.iter().any(|root| blank(root)) {
        return Err(CacheError::Invalid(
            "Store cache requires explicit analysed repository roots.".into(),
        ));
    }
    let resolved = resolve_with_ancestor(directory)?;
    for root in analysed_roots {
        let root = resolve_with_ancestor(root)?;
        if resolved.starts_with(&root) {
            return Err(CacheError::Invalid(format!(
                "Store cache directory must be outside the analysed repository ({}): {}",
                root.display(),
                directory.display()
            )));
        }
    }
    Ok(resolved)
}

// @topic disk-cache-envelope
/// Each target directory and the root of the Git checkout holding it.
pub fn collect_analysed_target_roots(targets: &[&Path]) -> Result<Vec<PathBuf>, CacheError> {
    let mut roots = Vec::new();
    for target in targets {
        if target.as_os_str().is_empty() {
            continue;
        }
        let target = absolute(target)?;
        let top = git_top_level(&target);
        for root in std::iter::once(target).chain(top) {
            if !roots.contains(&root) {
                roots.push(root);
            }
        }
    }
    Ok(roots)
}

fn default_cache_root() -> Option<PathBuf> {
    let set = |name: &str| {
        std::env::var(name)
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    };
    if let Some(explicit) = set("ARCHLENS_CACHE_DIR") {
        return Some(explicit.into());
    }
    if let Some(xdg) = set("XDG_CACHE_HOME") {
        return Some(PathBuf::from(xdg).join("arch-lens"));
    }
    Some(std::env::home_dir()?.join(".cache").join("arch-lens"))
}

// @topic disk-cache-envelope
/// Places the cache outside every analysed root (`repo`, `review` and the checkouts holding them
/// and the working directory), under the first 24 hex characters of the producer identity.
pub fn resolve_cache_layout(
    producer: ProducerIdentity,
    cache_dir: Option<&Path>,
    disabled: bool,
    repo: Option<&Path>,
    review: Option<&Path>,
) -> Result<CacheLayout, CacheError> {
    let cwd = std::env::current_dir()?;
    let primary = absolute(repo.or(review).unwrap_or(&cwd))?;
    let repository_root = git_top_level(&primary).unwrap_or(primary);
    let mut exclude_roots = vec![repository_root.clone()];
    for target in [repo, review].into_iter().flatten() {
        exclude_roots.push(absolute(target)?);
    }
    exclude_roots.extend(git_top_level(&cwd));
    let mut seen = BTreeSet::new();
    exclude_roots.retain(|root| seen.insert(root.clone()));

    let mut layout = CacheLayout {
        enabled: false,
        cache_root: None,
        content_id: producer.content_id.clone(),
        producer,
        engine_dir: None,
        bundle_dir: None,
        exclude_roots,
        warning: None,
    };
    if disabled {
        return Ok(layout);
    }
    if cache_dir.is_some_and(|dir| dir.to_string_lossy().trim().is_empty()) {
        return Err(CacheError::Invalid(
            "--cache requires a non-empty directory path.".into(),
        ));
    }
    let Some(candidate) = cache_dir.map(Path::to_path_buf).or_else(default_cache_root) else {
        return Ok(layout);
    };
    let candidate = absolute(&candidate)?;
    let root = match assert_cache_outside_roots(&candidate, &layout.exclude_roots) {
        Ok(root) => root,
        Err(_) => {
            let fallback = std::env::temp_dir()
                .join("arch-lens-cache")
                .join(&sha256_hex(&*repository_root.to_string_lossy())[..16]);
            let root = assert_cache_outside_roots(&fallback, &layout.exclude_roots)?;
            layout.warning = Some(format!(
                "Cache directory {} is inside analysed root; using {} instead.",
                candidate.display(),
                root.display()
            ));
            root
        }
    };
    layout.enabled = true;
    let engine_dir = root.join("engine-store").join(&layout.content_id);
    if let Err(err) = check_cache_subdir(&root, &engine_dir) {
        let msg = format!("Warning: {err}; skipping store cache.");
        layout.warning = Some(match layout.warning.take() {
            Some(existing) => format!("{existing}\n{msg}"),
            None => msg,
        });
    } else {
        layout.engine_dir = Some(engine_dir);
    }
    layout.bundle_dir = Some(root.join(BUNDLE_KIND).join(&layout.content_id));
    layout.cache_root = Some(root);
    Ok(layout)
}

// @topic disk-cache-envelope
/// Checks that every existing directory strictly below `cache_root` through `dir` is a real
/// directory (allowing `cache_root` itself to be linked and allowing missing suffixes).
pub fn check_cache_subdir(cache_root: &Path, dir: &Path) -> Result<(), CacheError> {
    super::containment::check_real_dirs_under_cache(cache_root, dir, true)
        .map_err(CacheError::Invalid)
}
