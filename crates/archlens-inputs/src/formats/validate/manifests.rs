//! Mirrors `src/connectors/validate.ts`: shape checks on runtime and input manifests.

use indexmap::IndexMap;
use serde_json::{Map, Value};

use crate::formats::model::{
    InputsManifest, InputsManifestEntry, RuntimeBundleEntry, RuntimeManifest,
};
use crate::formats::{Entries, Format, assert_singleton_groups};
use archlens_core::js::json_stringify;
use archlens_core::validate::{as_object, assert_allowed_keys, assert_optional_string_record};

use super::{array, assert_schema_version, each, optional_string, string};

fn validate_runtime_bundle(value: &Value, at: &str) -> Result<RuntimeBundleEntry, String> {
    let obj = as_object(Some(value), at)?;
    let keys = ["bundlePath", "sourceMapPath", "sha256", "sourceMapSha256"];
    assert_allowed_keys(obj, &keys, at)?;
    Ok(RuntimeBundleEntry {
        bundle_path: string(obj, "bundlePath", at)?,
        source_map_path: optional_string(obj, "sourceMapPath", at)?,
        sha256: optional_string(obj, "sha256", at)?,
        source_map_sha256: optional_string(obj, "sourceMapSha256", at)?,
    })
}

fn tool_versions(
    obj: &Map<String, Value>,
    at: &str,
) -> Result<Option<IndexMap<String, String>>, String> {
    assert_optional_string_record(obj.get("toolVersions"), &format!("{at}.toolVersions"))
}

// @topic schema-validation
pub fn validate_runtime_manifest(value: &Value) -> Result<RuntimeManifest, String> {
    let at = "runtimeManifest";
    let obj = as_object(Some(value), at)?;
    let keys = [
        "schemaVersion",
        "revision",
        "cpuProfilePath",
        "cpuProfileSha256",
        "coveragePath",
        "coverageSha256",
        "bundles",
        "sourceRoot",
        "command",
        "toolVersions",
        "createdAt",
    ];
    assert_allowed_keys(obj, &keys, at)?;
    assert_schema_version(obj, at)?;
    Ok(RuntimeManifest {
        schema_version: 1,
        revision: optional_string(obj, "revision", at)?,
        cpu_profile_path: string(obj, "cpuProfilePath", at)?,
        cpu_profile_sha256: optional_string(obj, "cpuProfileSha256", at)?,
        coverage_path: optional_string(obj, "coveragePath", at)?,
        coverage_sha256: optional_string(obj, "coverageSha256", at)?,
        bundles: each(
            array(obj, "bundles", at)?,
            "runtimeManifest.bundles",
            validate_runtime_bundle,
        )?,
        source_root: optional_string(obj, "sourceRoot", at)?,
        command: optional_string(obj, "command", at)?,
        tool_versions: tool_versions(obj, at)?,
        created_at: optional_string(obj, "createdAt", at)?,
    })
}

const SUITE_ID_PATTERN: &str = "/^[A-Za-z0-9._-]+$/";

/// Outcome bucket of a suite-bearing input kind; the Jest and Playwright kinds load as test results.
fn suite_bucket_of(kind: &str) -> Option<&'static str> {
    let format = Format::for_kind(kind)?;
    (format.entries() == Entries::Suites).then_some(format.descriptor().id)
}

pub(super) fn assert_suite_field(suite: &Value, kind: &str, at: &str) -> Result<String, String> {
    if suite_bucket_of(kind).is_none() {
        return Err(format!(
            "{at}.suite is only supported for gates and test-results inputs, not {kind}"
        ));
    }
    suite
        .as_str()
        .filter(|s| {
            !s.is_empty()
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
        .map(str::to_string)
        .ok_or_else(|| {
            format!(
                "{at}.suite must match {SUITE_ID_PATTERN} (letters, digits, \"-\", \"_\", \".\"): {}",
                json_stringify(suite)
            )
        })
}

fn validate_inputs_manifest_entry(value: &Value, at: &str) -> Result<InputsManifestEntry, String> {
    let obj = as_object(Some(value), at)?;
    let keys = [
        "kind",
        "path",
        "sha256",
        "suite",
        "revision",
        "command",
        "toolVersions",
        "createdAt",
    ];
    assert_allowed_keys(obj, &keys, at)?;
    let kind = string(obj, "kind", at)?;
    let path = string(obj, "path", at)?;
    let sha256 = string(obj, "sha256", at)?;
    let suite = obj
        .get("suite")
        .map(|suite| assert_suite_field(suite, &kind, at))
        .transpose()?;
    Ok(InputsManifestEntry {
        kind,
        path,
        sha256,
        suite,
        revision: optional_string(obj, "revision", at)?,
        command: optional_string(obj, "command", at)?,
        tool_versions: tool_versions(obj, at)?,
        created_at: optional_string(obj, "createdAt", at)?,
    })
}

#[derive(Default)]
struct SuiteBucket<'a> {
    total: usize,
    with_suite: usize,
    paths: IndexMap<&'a str, &'a str>,
}

/// Suite ids are unique per outcome bucket within one manifest, and a bucket either sets them on
/// every entry or on none.
fn assert_suite_ids_per_bucket(entries: &[InputsManifestEntry]) -> Result<(), String> {
    let mut by_bucket: IndexMap<&str, SuiteBucket> = IndexMap::new();
    for entry in entries {
        let Some(bucket) = suite_bucket_of(&entry.kind) else {
            continue;
        };
        let group = by_bucket.entry(bucket).or_default();
        group.total += 1;
        let Some(suite) = &entry.suite else {
            continue;
        };
        group.with_suite += 1;
        if let Some(first) = group.paths.insert(suite, &entry.path) {
            return Err(format!(
                "duplicate {bucket} suite \"{suite}\" in one manifest: {first} and {}",
                entry.path
            ));
        }
    }
    for (bucket, group) in by_bucket {
        if group.with_suite > 0 && group.with_suite < group.total {
            return Err(format!(
                "{bucket} inputs must all set \"suite\" or none in one manifest: {} of {} lack it",
                group.total - group.with_suite,
                group.total
            ));
        }
    }
    Ok(())
}

// @topic schema-validation
pub fn validate_inputs_manifest(value: &Value) -> Result<InputsManifest, String> {
    let at = "inputsManifest";
    let obj = as_object(Some(value), at)?;
    let keys = [
        "schemaVersion",
        "revision",
        "inputs",
        "command",
        "toolVersions",
        "createdAt",
    ];
    assert_allowed_keys(obj, &keys, at)?;
    assert_schema_version(obj, at)?;
    let revision = optional_string(obj, "revision", at)?;
    let inputs = each(
        array(obj, "inputs", at)?,
        "inputsManifest.inputs",
        validate_inputs_manifest_entry,
    )?;
    assert_singleton_groups(&inputs)?;
    assert_suite_ids_per_bucket(&inputs)?;
    Ok(InputsManifest {
        schema_version: 1,
        revision,
        inputs,
        command: optional_string(obj, "command", at)?,
        tool_versions: tool_versions(obj, at)?,
        created_at: optional_string(obj, "createdAt", at)?,
    })
}

#[cfg(test)]
mod tests {
    //! Expected values are what `dist/connectors/validate.js` does for the same inputs.
    use super::*;
    use serde_json::json;

    #[test]
    fn suites_are_all_or_none_across_the_kinds_of_one_bucket() {
        let manifest = json!({"schemaVersion": 1, "inputs": [
            {"kind": "jest-json", "path": "a", "sha256": "x", "suite": "unit"},
            {"kind": "test-results", "path": "b", "sha256": "x"},
        ]});
        assert_eq!(
            validate_inputs_manifest(&manifest),
            Err("test-results inputs must all set \"suite\" or none in one manifest: 1 of 2 lack it".to_string())
        );
    }

    #[test]
    fn bundle_paths_are_compared_after_normalizing() {
        let manifest = json!({"schemaVersion": 1, "inputs": [
            {"kind": "bundle", "path": "./d//a.js", "sha256": "x"},
            {"kind": "bundle", "path": "d\\a.js", "sha256": "x"},
        ]});
        assert_eq!(
            validate_inputs_manifest(&manifest),
            Err("Duplicate runtime input: d\\a.js (duplicate bundle path)".to_string())
        );
    }
}
