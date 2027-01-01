//! Mirrors the file reading of `src/connectors/host.ts`: the capped reader and the hashes of the
//! files a manifest declares. Inputs are read as inert bytes and never executed.

use std::cell::RefCell;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::rc::Rc;

use archlens_core::connectors::checks::DEFAULT_MAX_INPUT_BYTES;
use archlens_core::js::{
    js_trim, json_parse, node_fs_error_or_display, path_dirname, path_resolve, to_lower_case,
};
use archlens_engine::sha256_hex;
pub use archlens_inputs::load::SafeReadFailure;
use archlens_inputs::load::{Reference, visit_manifest_refs};
use archlens_inputs::registry::{NormalizedManifest, parse_manifest, parse_nested_manifest};
use serde::Serialize;
use sha2::{Digest, Sha256};

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SafeRead {
    pub buffer: Vec<u8>,
    pub bytes: u64,
    pub sha256: String,
}

type Snapshot = Result<Rc<SafeRead>, SafeReadFailure>;

#[derive(Default)]
struct ManifestReads {
    manifests: HashMap<String, Snapshot>,
    permitted_inputs: HashMap<String, (PathBuf, Option<PathBuf>)>,
    dependency_hashes: HashMap<String, Option<(String, u64)>>,
    drift: Option<String>,
}

thread_local! {
    static READS: RefCell<Option<ManifestReads>> = const { RefCell::new(None) };
}

// @topic external-input-connectors
/// Scope the manifest snapshots to one synchronous command, including early returns and unwinds.
pub fn with_manifest_reads<T>(f: impl FnOnce() -> T) -> T {
    struct Restore(Option<ManifestReads>);
    impl Drop for Restore {
        fn drop(&mut self) {
            READS.set(self.0.take());
        }
    }
    let _restore = Restore(READS.replace(Some(ManifestReads::default())));
    f()
}

fn too_large(path: &str, max_bytes: u64, size: u64) -> SafeReadFailure {
    SafeReadFailure {
        reason: "too-large",
        detail: format!("{path} ({size} bytes) exceeds {max_bytes} byte cap"),
        bytes: Some(size),
    }
}

fn check_hash(
    read: &SafeRead,
    file_path: &str,
    expected_sha256: Option<&str>,
) -> Result<(), SafeReadFailure> {
    let digest = &read.sha256;
    if let Some(expected) = expected_sha256.filter(|e| !e.is_empty())
        && *digest != to_lower_case(js_trim(expected))
    {
        let detail = format!("SHA-256 mismatch for {file_path}: expected {expected}, got {digest}");
        return Err(SafeReadFailure {
            reason: "unknown-format",
            detail,
            bytes: Some(read.bytes),
        });
    }
    Ok(())
}

pub(crate) fn authorize_manifest_input(path: &Path, root: &Path, resolved: Option<&Path>) {
    READS.with_borrow_mut(|active| {
        if let Some(reads) = active {
            reads
                .permitted_inputs
                .entry(path.to_string_lossy().into_owned())
                .or_insert_with(|| (root.to_path_buf(), resolved.map(Path::to_path_buf)));
        }
    });
}

fn checked_input_path(path: &str) -> Result<Option<PathBuf>, SafeReadFailure> {
    let resolved = fs::canonicalize(path).ok();
    let permitted = READS.with_borrow(|active| {
        active
            .as_ref()
            .and_then(|reads| reads.permitted_inputs.get(path).cloned())
    });
    if permitted.is_some_and(|(root, expected)| match expected {
        Some(expected) => resolved.as_ref() != Some(&expected),
        None => resolved
            .as_ref()
            .is_some_and(|current| !current.starts_with(root)),
    }) {
        return Err(drift_failure(path, "after manifest containment"));
    }
    Ok(resolved)
}

fn drift_failure(path: &str, phase: &str) -> SafeReadFailure {
    let detail = format!("Input file changed {phase}: {path}");
    READS.with_borrow_mut(|active| {
        if let Some(reads) = active {
            reads.drift.get_or_insert_with(|| detail.clone());
        }
    });
    SafeReadFailure {
        reason: "unknown-format",
        detail,
        bytes: None,
    }
}

pub(crate) fn manifest_input_drift() -> Option<String> {
    READS.with_borrow(|active| active.as_ref().and_then(|reads| reads.drift.clone()))
}

/// Streams declared data files into the command snapshot; loaders verify their consumed bytes
/// against this digest, while oversized files still reach the loader's existing cap.
pub(crate) fn hash_manifest_data_file(path: &str) -> Result<Option<String>, SafeReadFailure> {
    let resolved = checked_input_path(path)?;
    if let Some(snapshot) = READS.with_borrow(|active| {
        active
            .as_ref()
            .and_then(|reads| reads.dependency_hashes.get(path).cloned())
    }) {
        return Ok(snapshot.map(|(hash, _)| hash));
    }
    let target = resolved.as_deref().unwrap_or(Path::new(path));
    let hash = match fs::metadata(target) {
        Ok(stat) if stat.is_file() => {
            let unreadable = |error: std::io::Error, syscall: &str| SafeReadFailure {
                reason: "unreadable",
                detail: fs_detail(&error, syscall, path),
                bytes: Some(stat.len()),
            };
            let mut file = File::open(target).map_err(|error| unreadable(error, "open"))?;
            let mut hasher = Sha256::new();
            let bytes =
                std::io::copy(&mut file, &mut hasher).map_err(|error| unreadable(error, "read"))?;
            if checked_input_path(path)? != resolved {
                return Err(drift_failure(path, "while hashing"));
            }
            Some((hex::encode(hasher.finalize()), bytes))
        }
        Ok(_) => {
            return Err(SafeReadFailure {
                reason: "unreadable",
                detail: format!("{path} is not a regular file"),
                bytes: None,
            });
        }
        Err(error) if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
            None
        }
        Err(error) => {
            return Err(SafeReadFailure {
                reason: "unreadable",
                detail: fs_detail(&error, "stat", path),
                bytes: None,
            });
        }
    };
    READS.with_borrow_mut(|active| {
        if let Some(reads) = active {
            reads
                .dependency_hashes
                .insert(path.to_string(), hash.clone());
        }
    });
    Ok(hash.map(|(sha256, _)| sha256))
}

/// Manifest bytes and declared data-file digests are retained for one command.
pub(crate) fn read_manifest_file(path: &str, max_bytes: u64, expected: Option<&str>) -> Snapshot {
    let capture = || read_file_capped(path, max_bytes, None).map(Rc::new);
    let cached = READS.with_borrow(|active| {
        active
            .as_ref()
            .and_then(|reads| reads.manifests.get(path).cloned())
    });
    let snapshot = if let Some(cached) = cached {
        // A smaller cap can refuse the file before any bytes have been captured.
        if let Err(failure) = &cached
            && failure.reason == "too-large"
            && failure.bytes.is_some_and(|n| n <= max_bytes)
        {
            capture()
        } else {
            cached
        }
    } else {
        capture()
    };
    READS.with_borrow_mut(|active| {
        if let Some(reads) = active {
            reads.manifests.insert(path.to_string(), snapshot.clone());
        }
    });
    let size = match &snapshot {
        Ok(read) => Some(read.bytes),
        Err(failure) => failure.bytes,
    };
    if let Some(size) = size.filter(|&size| size > max_bytes) {
        return Err(too_large(path, max_bytes, size));
    }
    let read = snapshot?;
    check_hash(&read, path, expected)?;
    Ok(read)
}

/// `path.resolve(file_path)`. A relative path is an error when the current folder cannot be named,
/// as when it has been deleted: no other folder stands in for it.
pub(crate) fn resolve_from_cwd(file_path: &str) -> std::io::Result<String> {
    let cwd = if file_path.starts_with('/') {
        "/".into()
    } else {
        std::env::current_dir()?
    };
    Ok(path_resolve(&cwd.to_string_lossy(), &[file_path]))
}

fn fs_detail(error: &std::io::Error, syscall: &str, path: &str) -> String {
    node_fs_error_or_display(error, syscall, path)
}

// @topic external-input-connectors
pub fn read_file_capped(
    file_path: &str,
    max_bytes: u64,
    expected_sha256: Option<&str>,
) -> Result<SafeRead, SafeReadFailure> {
    let failure = |reason: &'static str, detail: String, bytes: Option<u64>| SafeReadFailure {
        reason,
        detail,
        bytes,
    };
    let resolved = checked_input_path(file_path)?;
    let target = resolved.as_deref().unwrap_or(Path::new(file_path));
    let dependency = READS.with_borrow(|active| {
        active
            .as_ref()
            .and_then(|reads| reads.dependency_hashes.get(file_path).cloned())
    });
    if dependency.as_ref().is_some_and(Option::is_none)
        && fs::metadata(target).is_ok_and(|stat| stat.is_file())
    {
        return Err(drift_failure(
            file_path,
            "after its report cache key was computed",
        ));
    }
    let stat = fs::metadata(target).map_err(|error| {
        let reason = if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) {
            "missing"
        } else {
            "unreadable"
        };
        failure(reason, fs_detail(&error, "stat", file_path), None)
    })?;
    if !stat.is_file() {
        let detail = format!("{file_path} is not a regular file");
        return Err(failure("unreadable", detail, None));
    }
    if let Some(Some((_, bytes))) = dependency.as_ref()
        && stat.len() != *bytes
    {
        return Err(drift_failure(
            file_path,
            "after its report cache key was computed",
        ));
    }
    if stat.len() > max_bytes {
        return Err(too_large(file_path, max_bytes, stat.len()));
    }

    let unreadable = |error: std::io::Error, syscall: &str| {
        failure(
            "unreadable",
            fs_detail(&error, syscall, file_path),
            Some(stat.len()),
        )
    };
    let file = File::open(target).map_err(|error| unreadable(error, "open"))?;
    let mut buffer = Vec::new();
    // Bounded too, in case the file grows after the size check.
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut buffer)
        .map_err(|error| unreadable(error, "read"))?;
    let bytes = buffer.len() as u64;
    if bytes > max_bytes {
        if dependency.is_some() {
            return Err(drift_failure(file_path, "while loading"));
        }
        return Err(too_large(file_path, max_bytes, bytes));
    }

    let digest = sha256_hex(&buffer);
    if checked_input_path(file_path)? != resolved {
        return Err(drift_failure(file_path, "while loading"));
    }
    if let Some(Some(snapshot)) = dependency.as_ref()
        && (snapshot.1 != bytes || snapshot.0 != digest)
    {
        return Err(drift_failure(
            file_path,
            "after its report cache key was computed",
        ));
    }
    let read = SafeRead {
        buffer,
        bytes,
        sha256: digest,
    };
    check_hash(&read, file_path, expected_sha256)?;
    Ok(read)
}

// @topic [external-input-connectors, sha256-hashing]
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestDependencyHash {
    pub kind: String,
    pub path: String,
    pub resolved_path: String,
    pub sha256: String,
    pub bytes: u64,
}

// @topic [external-input-connectors, sha256-hashing]
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestDependencyHashes {
    pub manifest_path: String,
    /// `runtime` or `inputs`.
    pub manifest_kind: &'static str,
    pub manifest_sha256: String,
    pub dependencies: Vec<ManifestDependencyHash>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestDependencyFailure {
    pub manifest_path: String,
    pub reason: &'static str,
    pub failed_path: String,
    pub detail: String,
}

/// Why one declared file could not be hashed: the reason, the file and the detail.
type Failed = (&'static str, String, String);

// @topic [external-input-connectors, sha256-hashing]
/// Reads and hashes only the inputs a validated manifest declares, telling a nested runtime
/// manifest by its `kind` rather than its file extension.
pub fn read_manifest_dependency_hashes(
    manifest_path: &str,
    max_bytes: Option<u64>,
) -> Result<ManifestDependencyHashes, ManifestDependencyFailure> {
    let abs_manifest =
        resolve_from_cwd(manifest_path).map_err(|error| ManifestDependencyFailure {
            manifest_path: manifest_path.to_string(),
            reason: "unreadable",
            failed_path: manifest_path.to_string(),
            detail: error.to_string(),
        })?;
    let failed = |(reason, failed_path, detail): Failed| ManifestDependencyFailure {
        manifest_path: abs_manifest.clone(),
        reason,
        failed_path,
        detail,
    };
    let max_bytes = max_bytes.unwrap_or(DEFAULT_MAX_INPUT_BYTES);
    let manifest = read_manifest_file(&abs_manifest, max_bytes, None)
        .map_err(|f| failed((f.reason, abs_manifest.clone(), f.detail)))?;
    let normalized = json_parse(&String::from_utf8_lossy(&manifest.buffer))
        .and_then(|json| parse_manifest(&json))
        .map_err(|detail| failed(("unknown-format", abs_manifest.clone(), detail)))?;

    let mut dependencies = Vec::new();
    visit_manifest_refs(&normalized, &path_dirname(&abs_manifest), |item| {
        let resolved = path_resolve(item.base_dir, &[item.path]);
        let read = if item.reference == Reference::File {
            read_file_capped(&resolved, max_bytes, item.sha256).map(Rc::new)
        } else {
            read_manifest_file(&resolved, max_bytes, item.sha256)
        }
        .map_err(|f| (f.reason, resolved.clone(), f.detail))?;
        dependencies.push(ManifestDependencyHash {
            kind: item.kind.to_string(),
            path: item.path.to_string(),
            resolved_path: resolved.clone(),
            sha256: read.sha256.clone(),
            bytes: read.bytes,
        });
        if item.reference != Reference::Explicit {
            return Ok(None);
        }
        parse_nested_manifest(&read.buffer)
            .map(Some)
            .map_err(|detail| ("unknown-format", resolved, detail))
    })
    .map_err(failed)?;
    Ok(ManifestDependencyHashes {
        manifest_path: abs_manifest,
        manifest_kind: match normalized {
            NormalizedManifest::Runtime(_) => "runtime",
            NormalizedManifest::Inputs(_) => "inputs",
        },
        manifest_sha256: manifest.sha256.clone(),
        dependencies,
    })
}

#[cfg(test)]
mod tests;
