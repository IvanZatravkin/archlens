//! Plan manifest inputs in validation order. The host supplies checked bytes for each request.

use serde::Serialize;

use crate::formats::checks::{
    CaptureContext, DEFAULT_MAX_INPUT_BYTES, FailedConnectorParams, byte_size_of_raw,
};
use crate::formats::model::{ConnectorResult, RuntimeManifest};
use crate::formats::registry::NormalizedManifest;
use crate::formats::{self, Format};
pub use crate::formats::{LoadedInputsBundle, accepted_history_warnings};
pub use crate::input::{
    ManifestRef, ReadRequest, Reader, Reference, SafeReadFailure, TestMappingPayload,
};
use crate::input::{head_revision, presence_from_reason, revision_side, schema_from_reason};
use archlens_core::js::{path_dirname, path_resolve};
use archlens_core::util::slash;

pub(super) type Last<T> = Option<T>;
pub(super) type All<T> = Vec<T>;

pub(super) fn parse_single_file<T, E>(
    raw: &[u8],
    context: Option<&CaptureContext>,
    too_large_detail: impl FnOnce(u64, u64) -> String,
    parse_and_validate: impl FnOnce(&str) -> Result<T, String>,
    failed: impl Fn(&str, String, u64) -> E,
) -> Result<(u64, T), E> {
    let bytes = byte_size_of_raw(raw);
    let cap = context
        .and_then(|context| context.max_file_bytes)
        .unwrap_or(DEFAULT_MAX_INPUT_BYTES);
    if bytes > cap {
        return Err(failed("too-large", too_large_detail(bytes, cap), bytes));
    }
    let text = String::from_utf8_lossy(raw);
    parse_and_validate(&text)
        .map(|parsed| (bytes, parsed))
        .map_err(|detail| failed("unknown-format", detail, bytes))
}

pub(super) trait Slot<T> {
    fn omit(&self) -> bool;
    fn record(&mut self, result: T);
}

impl<T> Slot<T> for Last<T> {
    fn omit(&self) -> bool {
        self.is_none()
    }
    fn record(&mut self, result: T) {
        *self = Some(result);
    }
}

impl<T> Slot<T> for All<T> {
    fn omit(&self) -> bool {
        false
    }
    fn record(&mut self, result: T) {
        self.push(result);
    }
}

/// The entry as `results` holds it, with its facts as plain JSON.
pub(super) fn erase<F: Serialize>(result: &ConnectorResult<F>) -> Result<ConnectorResult, String> {
    let facts = result
        .facts
        .as_ref()
        .map(serde_json::to_value)
        .transpose()
        .map_err(|error| error.to_string())?;
    Ok(ConnectorResult {
        schema_version: result.schema_version,
        connector_id: result.connector_id.clone(),
        facts,
        checks: result.checks.clone(),
        status_lines: result.status_lines.clone(),
    })
}

// @topic external-input-connectors
pub fn visit_manifest_refs<E>(
    manifest: &NormalizedManifest,
    base_dir: &str,
    mut on_ref: impl FnMut(ManifestRef<'_>) -> Result<Option<RuntimeManifest>, E>,
) -> Result<(), E> {
    fn visit<E>(
        runtime: &RuntimeManifest,
        dir: &str,
        f: &mut impl FnMut(ManifestRef<'_>) -> Result<Option<RuntimeManifest>, E>,
    ) -> Result<(), E> {
        for item in formats::host_refs(runtime, dir) {
            f(item)?;
        }
        Ok(())
    }
    match manifest {
        NormalizedManifest::Runtime(runtime) => visit(runtime, base_dir, &mut on_ref),
        NormalizedManifest::Inputs(inputs) => {
            for item in formats::input_refs(inputs, base_dir) {
                let path = item.path;
                if let Some(nested) = on_ref(item)? {
                    let dir = path_dirname(&path_resolve(base_dir, &[path]));
                    visit(&nested, &dir, &mut on_ref)?;
                }
            }
            Ok(())
        }
    }
}

// @topic external-input-connectors
pub fn load_manifest(
    manifest: NormalizedManifest,
    manifest_path: &str,
    base_dir: &str,
    context: Option<&CaptureContext>,
    request: &Reader<'_>,
) -> Result<LoadedInputsBundle, String> {
    let mut bundle = LoadedInputsBundle {
        manifest_path: slash(manifest_path),
        ..LoadedInputsBundle::default()
    };

    let manifest = match manifest {
        NormalizedManifest::Runtime(manifest) => {
            bundle.load_host(manifest, base_dir, context, request)?;
            return Ok(bundle);
        }
        NormalizedManifest::Inputs(manifest) => manifest,
    };
    let inputs = bundle.prepare(&manifest, base_dir, context, request)?;
    for entry in inputs.remaining() {
        let format = Format::for_kind(&entry.kind)
            .ok_or_else(|| format!("Unknown input kind {} in {manifest_path}", entry.kind))?;
        let entry_abs = path_resolve(base_dir, &[&entry.path]);

        let connector = format.descriptor();
        let loaded = match request(ReadRequest {
            path: &entry_abs,
            sha256: Some(&entry.sha256),
            manifest: format.needs_host(),
        }) {
            Ok(raw) => format.load(&mut bundle, &inputs, entry, &entry_abs, raw)?,
            Err(SafeReadFailure {
                reason,
                detail,
                bytes,
            }) => format.failed(FailedConnectorParams {
                connector_id: connector.id.to_string(),
                kind: entry.kind.clone(),
                path: Some(entry.path.clone()),
                suite: entry.suite.clone(),
                presence: presence_from_reason(reason).to_string(),
                schema: schema_from_reason(reason).to_string(),
                reason: reason.to_string(),
                impact: format!(
                    "{} input ({}) could not be loaded: {detail}",
                    connector.id, entry.path
                ),
                detail: Some(detail),
                bytes,
                expected_revision: head_revision(context),
                actual_revision: entry.revision.clone().or_else(|| manifest.revision.clone()),
                expected_side: revision_side(context),
            }),
        };
        bundle.add(loaded, context)?;
    }
    Ok(bundle)
}

#[cfg(test)]
mod tests {
    use super::super::checks::assert_registered_connectors_accepted;
    use super::super::registry::parse_manifest;
    use super::*;
    use serde_json::json;

    #[test]
    fn failed_reads_retain_typed_slots_and_only_optional_missing_or_oversized_inputs_pass() {
        let manifest = parse_manifest(&json!({"schemaVersion":1,"inputs":[
            {"kind":"trace-events","path":"a","sha256":"x"},
            {"kind":"gates","path":"b","sha256":"x","suite":"lint"},
            {"kind":"gpu-frame","path":"c","sha256":"x"},
            {"kind":"coverage","path":"d","sha256":"x"},
            {"kind":"gates","path":"e","sha256":"x","suite":"ci"}
        ]}))
        .unwrap();
        let bundle = load_manifest(manifest, "inputs.json", "/", None, &|item| {
            let reason = match item.path {
                "/b" => "too-large",
                "/e" => "unknown-format",
                _ => "missing",
            };
            Err(SafeReadFailure {
                reason,
                detail: item.path.to_string(),
                bytes: None,
            })
        })
        .unwrap();
        assert_eq!(
            bundle
                .results
                .iter()
                .map(|r| r.connector_id.as_str())
                .collect::<Vec<_>>(),
            [
                "trace-spans",
                "gates",
                "gpu-frame",
                "istanbul-coverage",
                "gates"
            ]
        );
        assert_eq!(bundle.spans.unwrap().checks, bundle.results[0].checks);
        assert_eq!(bundle.gates[0].checks.schema, "too-large");
        assert_eq!(bundle.gpu_frame[0].checks, bundle.results[2].checks);
        assert_eq!(bundle.coverage.unwrap().checks, bundle.results[3].checks);
        assert_eq!(
            bundle.gates[1].checks.inputs[0].suite.as_deref(),
            Some("ci")
        );
        assert_registered_connectors_accepted(&bundle.results[..3]).unwrap();
        let error = assert_registered_connectors_accepted(&bundle.results).unwrap_err();
        assert!(error.contains("/d") && error.contains("/e"), "{error}");
    }
}
