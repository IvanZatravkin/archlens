use archlens_core::js::{json_parse, path_resolve};
use serde_json::Value;

use crate::formats::checks::CaptureContext;
use crate::formats::model::{InputsManifest, InputsManifestEntry};
use crate::input::{CompanionCheck, ReadRequest, Reader, TestMappingPayload, compare, enforce};

pub(in crate::formats) const MAPPING: &str = "test-file-coverage";

pub(in crate::formats) fn read_mappings(
    manifest: &InputsManifest,
    base_dir: &str,
    context: Option<&CaptureContext>,
    request: &Reader<'_>,
) -> Result<(TestMappingPayload, Vec<CompanionCheck>), String> {
    let mut mappings = TestMappingPayload::default();
    let mut companions = Vec::new();
    for entry in manifest.inputs.iter().filter(|e| e.kind == MAPPING) {
        let raw = request(ReadRequest {
            path: &path_resolve(base_dir, &[&entry.path]),
            sha256: Some(&entry.sha256),
            manifest: false,
        })
        .map_err(|failure| {
            format!(
                "Could not read {} ({}): {}",
                entry.kind, entry.path, failure.detail
            )
        })?;
        companions.push(merge_mapping(
            entry,
            manifest,
            &raw,
            context,
            &mut mappings,
        )?);
    }
    Ok((mappings, companions))
}

fn merge_mapping(
    entry: &InputsManifestEntry,
    manifest: &InputsManifest,
    raw: &[u8],
    context: Option<&CaptureContext>,
    payload: &mut TestMappingPayload,
) -> Result<CompanionCheck, String> {
    let json = json_parse(&String::from_utf8_lossy(raw))?;
    if json.is_null() {
        return Err("Cannot read properties of null (reading 'revision')".to_string());
    }
    let embedded = json
        .get("revision")
        .and_then(Value::as_str)
        .map(str::to_string);
    let declared = entry.revision.clone().or_else(|| manifest.revision.clone());
    let revision = compare(declared, embedded, context);
    enforce(MAPPING, &revision, context)?;

    for (key, target) in [
        ("perTestFiles", &mut payload.per_test_files),
        ("perTestIstanbul", &mut payload.per_test_istanbul),
        ("perTestV8", &mut payload.per_test_v8),
    ] {
        // An array passes the `typeof` test and spreads into its indices.
        match json.get(key) {
            Some(Value::Object(map)) => {
                let merged = target.get_or_insert_default();
                merged.extend(map.iter().map(|(k, v)| (k.clone(), v.clone())));
            }
            Some(Value::Array(items)) => {
                let merged = target.get_or_insert_default();
                merged.extend(
                    items
                        .iter()
                        .enumerate()
                        .map(|(i, v)| (i.to_string(), v.clone())),
                );
            }
            _ => {}
        }
    }
    Ok(CompanionCheck {
        kind: entry.kind.clone(),
        path: entry.path.clone(),
        bytes: Some(raw.len() as u64),
        revision,
    })
}
