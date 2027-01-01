//! Filesystem boundary for validated input manifests.

use std::fs;
use std::path::{Path, PathBuf};
use std::rc::Rc;

use archlens_core::connectors::checks::{CaptureContext, DEFAULT_MAX_INPUT_BYTES};
use archlens_core::js::{json_parse, path_dirname, path_resolve};
pub use archlens_inputs::load::{
    LoadedInputsBundle, TestMappingPayload, accepted_history_warnings,
};
use archlens_inputs::load::{Reference, load_manifest, visit_manifest_refs};
use archlens_inputs::registry::{parse_manifest, parse_nested_manifest};

pub use crate::connectors_host::with_manifest_reads;
use crate::connectors_host::{
    authorize_manifest_input, manifest_input_drift, read_file_capped, read_manifest_file,
    resolve_from_cwd,
};

fn check_input_path(
    root_dir: &Path,
    real_root: &Path,
    base_dir: &str,
    declared: &str,
) -> Result<(), String> {
    let target = PathBuf::from(path_resolve(base_dir, &[declared]));
    let resolved = fs::canonicalize(&target).ok();
    if resolved.is_none() && fs::symlink_metadata(&target).is_ok_and(|m| m.is_symlink()) {
        return Err(format!(
            "Refusing input file outside manifest folder {}: {} (unresolvable symlink). Pass --allow-external-inputs to allow it.",
            real_root.display(),
            declared
        ));
    }
    let real_target = resolved.as_deref().unwrap_or(&target);
    let compare_root = if resolved.is_some() {
        real_root
    } else {
        root_dir
    };
    if !real_target.starts_with(compare_root) {
        return Err(format!(
            "Refusing input file outside manifest folder {}: {} (resolves to {}). Pass --allow-external-inputs to allow it.",
            real_root.display(),
            declared,
            real_target.display()
        ));
    }
    authorize_manifest_input(&target, real_root, resolved.as_deref());
    Ok(())
}

// @topic path-safety-normalization
/// Refuses any file referenced by a manifest (including nested manifests) whose real path
/// lies outside the top-level manifest's own folder. If the manifest itself cannot be read or
/// parsed, returns `Ok(())` so the loader reports its existing error.
pub fn check_manifest_inputs_inside_folder(manifest_path: &str) -> Result<(), String> {
    let Ok(abs_path) = resolve_from_cwd(manifest_path) else {
        return Ok(());
    };
    let Ok(read) = read_manifest_file(&abs_path, DEFAULT_MAX_INPUT_BYTES, None) else {
        return Ok(());
    };
    let Ok(manifest) =
        json_parse(&String::from_utf8_lossy(&read.buffer)).and_then(|json| parse_manifest(&json))
    else {
        return Ok(());
    };
    let base_dir = path_dirname(&abs_path);
    let real_root = fs::canonicalize(&base_dir)
        .map_err(|e| format!("Could not resolve manifest folder {base_dir}: {e}"))?;
    let root_dir = Path::new(&base_dir);
    visit_manifest_refs(&manifest, &base_dir, |item| {
        check_input_path(root_dir, &real_root, item.base_dir, item.path)?;
        if item.reference == Reference::File {
            return Ok(None);
        }
        let target = path_resolve(item.base_dir, &[item.path]);
        let Ok(read) = read_manifest_file(&target, DEFAULT_MAX_INPUT_BYTES, None) else {
            return Ok(None);
        };
        Ok(parse_nested_manifest(&read.buffer).ok())
    })
}

// @topic external-input-connectors
pub fn load_inputs_from_manifest(
    manifest_path: &str,
    context: Option<&CaptureContext>,
) -> Result<LoadedInputsBundle, String> {
    let abs_path = resolve_from_cwd(manifest_path)
        .map_err(|error| format!("Could not read manifest {manifest_path}: {error}"))?;
    let cap = context
        .and_then(|c| c.max_file_bytes)
        .unwrap_or(DEFAULT_MAX_INPUT_BYTES);
    let read = read_manifest_file(&abs_path, cap, None).map_err(|failure| {
        format!(
            "Could not read manifest {manifest_path}: {}",
            failure.detail
        )
    })?;
    let base_dir = path_dirname(&abs_path);
    let manifest = parse_manifest(&json_parse(&String::from_utf8_lossy(&read.buffer))?)?;
    let loaded = load_manifest(manifest, manifest_path, &base_dir, context, &|item| {
        if item.manifest {
            read_manifest_file(item.path, cap, item.sha256)
                .map(|file| Rc::unwrap_or_clone(file).buffer)
        } else {
            read_file_capped(item.path, cap, item.sha256).map(|file| file.buffer)
        }
    })?;
    if let Some(detail) = manifest_input_drift() {
        return Err(detail);
    }
    Ok(loaded)
}

#[cfg(test)]
mod tests;
