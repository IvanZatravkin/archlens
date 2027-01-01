use std::path::Path;

use archlens_core::connectors::checks::DEFAULT_MAX_INPUT_BYTES;
use archlens_core::js::{json_parse, path_resolve};
use archlens_engine::sha256_hex;
use archlens_inputs::load::{Reference, visit_manifest_refs};
use archlens_inputs::registry::{parse_manifest, parse_nested_manifest};
use serde_json::{Value, json};

use crate::connectors_host::{hash_manifest_data_file, read_manifest_file};

use super::layout::{CacheError, CacheLayout, absolute};

// @topic disk-cache-envelope
/// What decides the content of a report bundle built from two revisions.
#[derive(Clone, Copy)]
pub struct BundleKeyInput<'a> {
    pub base_revision: &'a str,
    pub head_revision: &'a str,
    pub repo_prefix: &'a str,
    pub base_supplied: bool,
    /// The config as the user wrote it (`UserConfig::written`): the order of its keys is part of a
    /// review's fingerprint.
    pub config: &'a Value,
    pub allow_revision_mismatch: bool,
    pub repo_title: &'a str,
    pub inputs_path: Option<&'a Path>,
    pub inputs_base_path: Option<&'a Path>,
}

/// Hashes an inputs manifest and the files it declares (including nested runtime manifests).
/// Data JSON files are hashed as bytes without scanning internal `"path"`/`"file"` keys.
/// Returns `None` when a manifest cannot be read or parsed so caching is skipped.
pub(super) fn hash_manifest(file: &Path) -> Option<Value> {
    let read = read_manifest_file(file.to_str()?, DEFAULT_MAX_INPUT_BYTES, None).ok()?;
    let parsed = json_parse(&String::from_utf8_lossy(&read.buffer)).ok()?;
    let manifest = parse_manifest(&parsed).ok()?;
    let base = file.parent().unwrap_or(Path::new("/")).to_string_lossy();
    let mut refs = Vec::new();
    visit_manifest_refs(&manifest, &base, |item| {
        let target = path_resolve(item.base_dir, &[item.path]);
        let hash_file =
            || -> Result<Option<String>, ()> { hash_manifest_data_file(&target).map_err(|_| ()) };
        if item.reference == Reference::File {
            refs.push(json!([item.path, hash_file()?]));
            return Ok(None);
        }
        match read_manifest_file(&target, DEFAULT_MAX_INPUT_BYTES, None) {
            Ok(nested) => {
                refs.push(json!([item.path, nested.sha256]));
                match parse_nested_manifest(&nested.buffer) {
                    Ok(parsed) => Ok(Some(parsed)),
                    Err(_) if item.reference == Reference::Implicit => Ok(None),
                    Err(_) => Err(()),
                }
            }
            Err(failure)
                if item.reference == Reference::Implicit && failure.reason == "too-large" =>
            {
                refs.push(json!([item.path, hash_file()?]));
                Ok(None)
            }
            Err(failure) if failure.reason == "missing" => {
                refs.push(json!([item.path, Value::Null]));
                Ok(None)
            }
            Err(_) => Err(()),
        }
    })
    .ok()?;
    Some(json!({ "sha256": read.sha256, "refs": refs }))
}

// @topic disk-cache-envelope
/// The key of a report bundle and of its facts text, or `Ok(None)` when referenced input files
/// cannot be listed, so the caller does not use the cache.
pub fn bundle_cache_key(
    layout: &CacheLayout,
    input: &BundleKeyInput<'_>,
) -> Result<Option<String>, CacheError> {
    let inputs = |path: Option<&Path>| -> Result<Option<Value>, CacheError> {
        Ok(match path {
            Some(path) => hash_manifest(&absolute(path)?),
            None => Some(Value::Null),
        })
    };
    let (Some(head_inputs), Some(base_inputs)) =
        (inputs(input.inputs_path)?, inputs(input.inputs_base_path)?)
    else {
        return Ok(None);
    };
    let payload = json!({
        "v": 3,
        "contentId": layout.content_id,
        "baseRevision": input.base_revision,
        "headRevision": input.head_revision,
        "repoPrefix": input.repo_prefix,
        "baseSupplied": input.base_supplied,
        "config": input.config,
        "allowRevisionMismatch": input.allow_revision_mismatch,
        "repoTitle": input.repo_title,
        "inputs": head_inputs,
        "inputsBase": base_inputs,
    });
    Ok(Some(sha256_hex(payload.to_string())))
}
