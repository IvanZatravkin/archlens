//! Runtime packaging, companion metadata and ordered requests for inert inputs.

use super::{Facts, Part, RuntimeBundleRawInput, RuntimeRawInput, parse};
use crate::formats::checks::{CaptureContext, FailedConnectorParams, make_failed_connector_result};
use crate::formats::model::{
    ConnectorResult, InputsManifest, InputsManifestEntry, RevisionCheck, RuntimeBundleEntry,
    RuntimeManifest,
};
use crate::formats::registry::parse_nested_manifest;
use crate::formats::validate::validate_runtime_manifest;
use crate::input::{
    CompanionCheck, Input, ReadRequest, Reader, compare, enforce, head_revision,
    presence_from_reason, revision_side, schema_from_reason,
};
use archlens_core::js::path_resolve;
use indexmap::IndexMap;

pub(in crate::formats) struct Prepared {
    pub(super) raw: Result<(RuntimeManifest, RuntimeRawInput), Box<FailedConnectorParams>>,
    pub(super) revision: RevisionCheck,
    pub(super) companions: Vec<CompanionCheck>,
}

pub(in crate::formats) fn flat_profile(manifest: &InputsManifest) -> Option<&InputsManifestEntry> {
    manifest
        .inputs
        .iter()
        .find(|entry| Part::of(&entry.kind) == Some(Part::Profile))
}

pub(in crate::formats) fn flat_entry(manifest: &InputsManifest) -> Option<&InputsManifestEntry> {
    flat_profile(manifest).or_else(|| {
        manifest
            .inputs
            .iter()
            .find(|entry| Part::of(&entry.kind) == Some(Part::Coverage))
    })
}

pub(in crate::formats) fn references(
    manifest: &RuntimeManifest,
) -> Vec<(&'static str, &str, Option<&str>)> {
    let mut refs = Vec::new();
    if !manifest.cpu_profile_path.is_empty() {
        refs.push((
            "cpuprofile",
            manifest.cpu_profile_path.as_str(),
            manifest.cpu_profile_sha256.as_deref(),
        ));
    }
    if let Some(path) = manifest.coverage_path.as_deref().filter(|p| !p.is_empty()) {
        refs.push(("v8-coverage", path, manifest.coverage_sha256.as_deref()));
    }
    for bundle in &manifest.bundles {
        refs.push(("bundle", &bundle.bundle_path, bundle.sha256.as_deref()));
        if let Some(path) = bundle.source_map_path.as_deref().filter(|p| !p.is_empty()) {
            refs.push(("source-map", path, bundle.source_map_sha256.as_deref()));
        }
    }
    refs
}

fn merge_tool_versions(
    fallback: Option<&IndexMap<String, String>>,
    preferred: Option<&IndexMap<String, String>>,
) -> Option<IndexMap<String, String>> {
    if fallback.is_none() && preferred.is_none() {
        return None;
    }
    let entries = fallback.into_iter().chain(preferred).flatten();
    Some(entries.map(|(k, v)| (k.clone(), v.clone())).collect())
}

/// `embedded_revision` falls back to the manifest's own revision.
pub(in crate::formats) fn prepare(
    manifest: RuntimeManifest,
    base_dir: &str,
    manifest_path: &str,
    context: Option<&CaptureContext>,
    declared_revision: Option<String>,
    embedded_revision: Option<String>,
    request: &Reader<'_>,
) -> Result<Prepared, String> {
    let embedded_revision = embedded_revision.or_else(|| manifest.revision.clone());
    let revision = compare(
        declared_revision.clone(),
        embedded_revision.clone(),
        context,
    );
    let read = |path: &str, sha256: Option<&str>| {
        request(ReadRequest {
            path: &path_resolve(base_dir, &[path]),
            sha256,
            manifest: false,
        })
    };
    let finish = |raw| {
        Ok(Prepared {
            raw,
            revision,
            companions: Vec::new(),
        })
    };
    let mut input = if manifest.cpu_profile_path.is_empty() {
        RuntimeRawInput {
            manifest_path: Some(manifest_path.to_string()),
            ..RuntimeRawInput::default()
        }
    } else {
        let cpu = read(
            &manifest.cpu_profile_path,
            manifest.cpu_profile_sha256.as_deref(),
        );
        let cpu = match cpu {
            Ok(cpu) => cpu,
            Err(failure) => {
                return finish(Err(Box::new(FailedConnectorParams {
                    connector_id: "runtime".to_string(),
                    kind: "cpuprofile".to_string(),
                    path: Some(manifest.cpu_profile_path.clone()),
                    suite: None,
                    presence: presence_from_reason(failure.reason).to_string(),
                    schema: schema_from_reason(failure.reason).to_string(),
                    reason: failure.reason.to_string(),
                    impact: "Runtime view has no CPU profile data.".to_string(),
                    detail: Some(failure.detail),
                    bytes: failure.bytes,
                    expected_revision: head_revision(context),
                    actual_revision: embedded_revision.or(declared_revision),
                    expected_side: revision_side(context),
                })));
            }
        };
        RuntimeRawInput {
            manifest_path: Some(manifest_path.to_string()),
            cpu_profile_bytes: Some(cpu.len() as u64),
            cpu_profile_raw: cpu,
            ..RuntimeRawInput::default()
        }
    };
    if let Some(path) = manifest.coverage_path.as_deref().filter(|p| !p.is_empty()) {
        match read(path, manifest.coverage_sha256.as_deref()) {
            Ok(coverage) => {
                input.coverage_bytes = Some(coverage.len() as u64);
                input.coverage_raw = Some(coverage);
            }
            Err(failure) => {
                input.coverage_missing_reason = Some(failure.reason.to_string());
                input.coverage_bytes = failure.bytes;
            }
        }
    }

    for b in &manifest.bundles {
        let mut bundle = RuntimeBundleRawInput {
            bundle_path: b.bundle_path.clone(),
            source_map_path: b.source_map_path.clone().filter(|p| !p.is_empty()),
            ..RuntimeBundleRawInput::default()
        };
        match read(&b.bundle_path, b.sha256.as_deref()) {
            Ok(text) => {
                bundle.bundle_bytes = Some(text.len() as u64);
                bundle.bundle_raw = Some(text);
            }
            Err(failure) => {
                bundle.bundle_missing_reason = Some(failure.reason.to_string());
                bundle.bundle_bytes = failure.bytes;
            }
        }
        match &bundle.source_map_path {
            Some(path) => match read(path, b.source_map_sha256.as_deref()) {
                Ok(map) => {
                    bundle.source_map_bytes = Some(map.len() as u64);
                    bundle.source_map_raw = Some(map);
                }
                Err(failure) => {
                    bundle.source_map_missing_reason = Some(failure.reason.to_string());
                    bundle.source_map_bytes = failure.bytes;
                }
            },
            None => bundle.source_map_missing_reason = Some("missing".to_string()),
        }
        input.bundles.push(bundle);
    }

    input.manifest = serde_json::to_value(&manifest).map_err(|error| error.to_string())?;

    finish(Ok((manifest, input)))
}

/// Builds the runtime manifest that flat `cpuprofile`, `v8-coverage`, `bundle` and `source-map`
/// entries stand for, and loads it.
pub(in crate::formats) fn flat(
    manifest: &InputsManifest,
    primary: &InputsManifestEntry,
    base_dir: &str,
    manifest_path: &str,
    context: Option<&CaptureContext>,
    request: &Reader<'_>,
) -> Result<Prepared, String> {
    let mut companions = Vec::new();
    for e in manifest
        .inputs
        .iter()
        .filter(|e| Part::of(&e.kind).is_some_and(|part| part != Part::Nested))
    {
        let declared = e.revision.clone().or_else(|| manifest.revision.clone());
        let revision = compare(declared, None, context);
        enforce("runtime", &revision, context)?;
        if !std::ptr::eq(e, primary) {
            companions.push(CompanionCheck {
                kind: e.kind.clone(),
                path: e.path.clone(),
                bytes: None,
                revision,
            });
        }
    }
    let has_profile = Part::of(&primary.kind) == Some(Part::Profile);
    let coverage = manifest
        .inputs
        .iter()
        .find(|e| Part::of(&e.kind) == Some(Part::Coverage));
    let coverage_revision = coverage.map(|entry| {
        compare(
            entry.revision.clone().or_else(|| manifest.revision.clone()),
            None,
            context,
        )
    });
    let maps: IndexMap<&str, &InputsManifestEntry> = manifest
        .inputs
        .iter()
        .filter(|e| Part::of(&e.kind) == Some(Part::Map))
        .filter_map(|e| Some((e.path.strip_suffix(".map")?, e)))
        .collect();
    let bundles = manifest
        .inputs
        .iter()
        .filter(|e| Part::of(&e.kind) == Some(Part::Bundle))
        .map(|e| {
            let map = maps.get(e.path.as_str());
            RuntimeBundleEntry {
                bundle_path: e.path.clone(),
                sha256: Some(e.sha256.clone()),
                source_map_path: map.map(|m| m.path.clone()),
                source_map_sha256: map.map(|m| m.sha256.clone()),
            }
        })
        .collect();
    let revision = primary
        .revision
        .clone()
        .or_else(|| manifest.revision.clone());
    let synthesized = RuntimeManifest {
        schema_version: 1,
        revision: revision.clone().filter(|r| !r.is_empty()),
        cpu_profile_path: if has_profile {
            primary.path.clone()
        } else {
            String::new()
        },
        cpu_profile_sha256: has_profile.then(|| primary.sha256.clone()),
        coverage_path: coverage.map(|e| e.path.clone()),
        coverage_sha256: coverage.map(|e| e.sha256.clone()),
        bundles,
        source_root: None,
        command: primary.command.clone().or_else(|| manifest.command.clone()),
        tool_versions: merge_tool_versions(
            manifest.tool_versions.as_ref(),
            primary.tool_versions.as_ref(),
        ),
        created_at: primary
            .created_at
            .clone()
            .or_else(|| manifest.created_at.clone()),
    };
    let validated = if has_profile {
        let value = serde_json::to_value(&synthesized).map_err(|error| error.to_string())?;
        validate_runtime_manifest(&value)?
    } else {
        synthesized
    };
    let mut result = prepare(
        validated,
        base_dir,
        manifest_path,
        context,
        revision,
        None,
        request,
    )?;
    if let Some(revision) = coverage_revision
        && let Ok((_, raw)) = &mut result.raw
    {
        raw.coverage_revision = Some(revision);
    }
    result.companions = companions;
    Ok(result)
}

/// Loads an entry that names a nested runtime manifest, filling its gaps from the outer one.
pub(in crate::formats) fn nested(
    connector_id: &str,
    manifest: &InputsManifest,
    entry: &InputsManifestEntry,
    dir: &str,
    raw: &[u8],
    context: Option<&CaptureContext>,
    request: &Reader<'_>,
) -> Result<ConnectorResult<Facts>, String> {
    let entry_revision = entry.revision.clone().or_else(|| manifest.revision.clone());
    let parsed = parse_nested_manifest(raw);
    let mut nested = match parsed {
        Ok(nested) => nested,
        Err(detail) => {
            return Ok(make_failed_connector_result(FailedConnectorParams {
                connector_id: connector_id.to_string(),
                kind: entry.kind.clone(),
                path: Some(entry.path.clone()),
                suite: None,
                presence: "present".to_string(),
                schema: "unknown-format".to_string(),
                reason: "unknown-format".to_string(),
                impact: format!("Runtime manifest ({}) is invalid: {detail}", entry.path),
                detail: Some(detail),
                bytes: Some(raw.len() as u64),
                expected_revision: head_revision(context),
                actual_revision: entry_revision,
                expected_side: revision_side(context),
            }));
        }
    };

    let embedded_revision = nested.revision.clone();
    if nested.revision.as_deref().is_none_or(str::is_empty)
        && entry_revision.as_deref().is_some_and(|r| !r.is_empty())
    {
        nested.revision = entry_revision.clone();
    }
    nested.command = nested
        .command
        .or_else(|| entry.command.clone())
        .or_else(|| manifest.command.clone());
    let outer_versions = merge_tool_versions(
        manifest.tool_versions.as_ref(),
        entry.tool_versions.as_ref(),
    );
    nested.tool_versions =
        merge_tool_versions(outer_versions.as_ref(), nested.tool_versions.as_ref());
    nested.created_at = nested
        .created_at
        .or_else(|| entry.created_at.clone())
        .or_else(|| manifest.created_at.clone());
    let prepared = prepare(
        nested,
        dir,
        &entry.path,
        context,
        entry_revision,
        embedded_revision,
        request,
    )?;
    parse(Input {
        data: prepared,
        context,
    })
}
