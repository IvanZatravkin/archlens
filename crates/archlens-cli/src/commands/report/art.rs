use std::path::{Path, PathBuf};

use archlens_core::connectors::checks::DEFAULT_MAX_INPUT_BYTES;
use archlens_report_model::doc::ReportFileError;
use archlens_report_model::model::{AuthorPng, ReportModel, valid_png_name};

/// Attach authored PNGs after resolution and before any report output is rendered.
pub(super) fn attach(
    model: &mut ReportModel,
    directory: Option<&Path>,
    roots: &[PathBuf],
) -> Result<(), String> {
    let mut remaining = DEFAULT_MAX_INPUT_BYTES;
    let mut root: Option<PathBuf> = None;
    model
        .sections
        .attach_art(&mut |name, uses| {
            let directory = directory
                .ok_or_else(|| ReportFileError(format!("Missing --art directory for {name}.")))?;
            if root.is_none() {
                root = Some(art_root(directory, roots).map_err(ReportFileError)?);
            }
            load_one(
                root.as_deref().expect("art directory resolved"),
                name,
                uses,
                &mut remaining,
            )
        })
        .map_err(|error| error.0)
}

fn art_root(directory: &Path, roots: &[PathBuf]) -> Result<PathBuf, String> {
    let canonical = std::fs::canonicalize(directory)
        .map_err(|error| format!("Cannot read art directory {}: {error}", directory.display()))?;
    let metadata = std::fs::metadata(&canonical)
        .map_err(|error| format!("Cannot read art directory {}: {error}", canonical.display()))?;
    if !metadata.is_dir() {
        return Err(format!(
            "Art path {} is not a directory.",
            canonical.display()
        ));
    }
    if !roots.is_empty() {
        archlens_store::cache::assert_cache_outside_roots(&canonical, roots).map_err(|error| {
            format!(
                "Art directory {} must be outside the analysed roots: {error}",
                canonical.display()
            )
        })?;
    }
    Ok(canonical)
}

pub(super) fn load_one(
    directory: &Path,
    name: &str,
    uses: usize,
    remaining: &mut u64,
) -> Result<AuthorPng, ReportFileError> {
    let fail = ReportFileError;
    if !valid_png_name(name) {
        return Err(fail(format!("Unsafe illustration PNG name {name:?}.")));
    }
    if uses == 0 {
        return Err(fail(format!("Illustration PNG {name} has no uses.")));
    }
    let uses = u64::try_from(uses)
        .map_err(|_| fail(format!("Illustration PNG {name} has too many uses.")))?;
    let path = directory.join(name);
    let leaf = std::fs::symlink_metadata(&path).map_err(|error| {
        fail(format!(
            "Cannot read illustration PNG {}: {error}",
            path.display()
        ))
    })?;
    if !leaf.file_type().is_file() {
        return Err(fail(format!(
            "Illustration PNG {} must be a regular nonsymlink file.",
            path.display()
        )));
    }
    let per_use_cap = *remaining / uses;
    let file = path
        .to_str()
        .ok_or_else(|| fail(format!("Art path is not UTF-8: {}", path.display())))?;
    let read = archlens_store::read_file_capped(file, per_use_cap, None).map_err(|error| {
        fail(format!(
            "Cannot read illustration PNG {}: {}",
            path.display(),
            error.detail
        ))
    })?;
    let total = read.bytes.checked_mul(uses).ok_or_else(|| {
        fail(format!(
            "Repeated illustration PNG {name} exceeds the byte budget."
        ))
    })?;
    *remaining = remaining.checked_sub(total).ok_or_else(|| {
        fail(format!(
            "Repeated illustration PNG {name} exceeds the byte budget."
        ))
    })?;
    let size = archlens_pictures::verify::read_png_dimensions(&read.buffer)
        .map_err(|error| fail(format!("Invalid illustration PNG {name}: {error}")))?;
    if size.width == 0 || size.height == 0 {
        return Err(fail(format!(
            "Illustration PNG {name} has zero dimensions."
        )));
    }
    let mut encoded = Vec::new();
    archlens_store::review_page::write_base64(&mut encoded, &read.buffer)
        .map_err(|error| fail(format!("Cannot encode illustration PNG {name}: {error}")))?;
    let base64 = String::from_utf8(encoded)
        .map_err(|error| fail(format!("Cannot encode illustration PNG {name}: {error}")))?;
    Ok(AuthorPng {
        width: size.width,
        height: size.height,
        base64,
    })
}
