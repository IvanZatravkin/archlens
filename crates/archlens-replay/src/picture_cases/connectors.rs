#[cfg(any(
    feature = "connectors-runtime",
    feature = "connectors-checks",
    feature = "connectors-validate",
    feature = "connectors-registry",
    feature = "connectors-istanbul-coverage",
    feature = "connectors-git-history",
))]
use super::outcome::{Fail, Outcome};
#[cfg(any(
    feature = "connectors-runtime",
    feature = "connectors-checks",
    feature = "connectors-validate",
    feature = "connectors-registry",
    feature = "connectors-istanbul-coverage",
    feature = "connectors-git-history",
))]
use serde_json::Value;

#[cfg(feature = "connectors-runtime")]
pub(super) fn connectors_runtime(name: &str, a: &[Value]) -> Option<Outcome> {
    use archlens_core::connectors::runtime::resolve_source_map_location;
    use archlens_inputs::runtime::*;
    let run = || -> Outcome {
        match name {
            "parseSourceMapText" => parse_source_map_text(&super::diagrams::raw(&a[0])?)
                .map_err(Fail::from)
                .and_then(super::read::out),
            "resolveSourceMapLocation" => super::read::out(resolve_source_map_location(
                &super::read::arg(a, 0)?,
                super::read::arg(a, 1)?,
                super::read::arg(a, 2)?,
            )),
            "computeLineStarts" => {
                super::read::out(compute_line_starts(&super::read::arg::<String>(a, 0)?))
            }
            "offsetToLineCol" => super::read::out(offset_to_line_col(
                &super::read::arg::<Vec<i64>>(a, 0)?,
                super::read::arg(a, 1)?,
            )),
            "parseRuntimeInputs" => {
                let i = &a[0];
                let bytes = |v: &Value| (!v.is_null()).then(|| super::diagrams::raw(v)).transpose();
                let bundles = i["bundles"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|b| {
                        Ok(RuntimeBundleRawInput {
                            bundle_path: super::read::field(b, "bundlePath")?,
                            source_map_path: super::read::field(b, "sourceMapPath")?,
                            bundle_raw: bytes(&b["bundleRaw"])?,
                            source_map_raw: bytes(&b["sourceMapRaw"])?,
                            bundle_missing_reason: super::read::field(b, "bundleMissingReason")?,
                            source_map_missing_reason: super::read::field(
                                b,
                                "sourceMapMissingReason",
                            )?,
                            bundle_bytes: super::read::field(b, "bundleBytes")?,
                            source_map_bytes: super::read::field(b, "sourceMapBytes")?,
                        })
                    })
                    .collect::<Result<Vec<_>, Fail>>()?;
                let input = RuntimeRawInput {
                    manifest: i["manifest"].clone(),
                    manifest_path: super::read::field(i, "manifestPath")?,
                    cpu_profile_raw: super::diagrams::raw(&i["cpuProfileRaw"])?,
                    cpu_profile_bytes: super::read::field(i, "cpuProfileBytes")?,
                    coverage_raw: bytes(&i["coverageRaw"])?,
                    coverage_bytes: super::read::field(i, "coverageBytes")?,
                    coverage_missing_reason: super::read::field(i, "coverageMissingReason")?,
                    coverage_revision: None,
                    bundles,
                };
                let context = a
                    .get(1)
                    .filter(|c| !c.is_null())
                    .map(super::diagrams::capture_context);
                parse_runtime_inputs(input, context.transpose()?.as_ref())
                    .map_err(Fail::from)
                    .and_then(super::read::out)
            }
            _ => Err(Fail::Harness("unknown".into())),
        }
    };
    [
        "parseSourceMapText",
        "resolveSourceMapLocation",
        "computeLineStarts",
        "offsetToLineCol",
        "parseRuntimeInputs",
    ]
    .contains(&name)
    .then(run)
}

#[cfg(feature = "connectors-checks")]
pub(super) fn connectors_checks(name: &str, a: &[Value]) -> Option<Outcome> {
    use super::read::{arg, field, out};
    use archlens_core::connectors::checks::*;
    use archlens_core::connectors::model::{ConnectorResult, RevisionCheck};
    let text = |i: usize| arg::<Option<String>>(a, i);
    let context = || {
        let index = usize::from(name == "capturedLineCountFor");
        a.get(index)
            .filter(|c| !c.is_null())
            .map(super::diagrams::capture_context)
            .transpose()
    };
    let names = [
        "sha256Hex",
        "normalizeSlash",
        "revisionsAgree",
        "checkRevision",
        "compareRevisions",
        "enforceRevisionMatch",
        "notAvailableContentCheck",
        "buildContentCheck",
        "formatRevisionStatusLine",
        "formatContentStatusLine",
        "formatMissingInputStatusLine",
        "buildConnectorStatusLines",
        "buildConnectorResult",
        "makeFailedConnectorResult",
        "capturedPathSet",
        "capturedLineCountFor",
        "byteSizeOfRaw",
        "assertLoadedConnectorsAccepted",
    ];
    let run = || -> Outcome {
        match name {
            "sha256Hex" => out(sha256_hex(&super::diagrams::raw(&a[0])?)),
            "normalizeSlash" => out(normalize_slash(&arg::<String>(a, 0)?)),
            "revisionsAgree" => out(revisions_agree(
                &arg::<String>(a, 0)?,
                &arg::<String>(a, 1)?,
            )),
            "checkRevision" => out(check_revision(
                text(0)?.as_deref(),
                text(1)?.as_deref(),
                text(2)?.as_deref(),
            )),
            "compareRevisions" => out(compare_revisions(RevisionComparisonInput {
                expected_revision: field(&a[0], "expectedRevision")?,
                declared_revision: field(&a[0], "declaredRevision")?,
                embedded_revision: field(&a[0], "embeddedRevision")?,
                expected_side: field(&a[0], "expectedSide")?,
            })),
            "enforceRevisionMatch" => {
                enforce_revision_match(
                    &arg::<String>(a, 0)?,
                    &arg::<RevisionCheck>(a, 1)?,
                    arg::<Option<bool>>(a, 2)?.unwrap_or(false),
                )?;
                Ok(Value::Null.into())
            }
            "notAvailableContentCheck" => out(not_available_content_check(text(0)?.as_deref())),
            "buildContentCheck" => out(build_content_check(ContentCheckParams {
                kind: field(&a[0], "kind")?,
                matched_files: field(&a[0], "matchedFiles")?,
                mapped_files: field(&a[0], "mappedFiles")?,
                mismatched_files: field(&a[0], "mismatchedFiles")?,
                missing_from_capture: field(&a[0], "missingFromCapture")?,
                detail: field(&a[0], "detail")?,
            })),
            "formatRevisionStatusLine" => out(format_revision_status_line(&arg(a, 0)?)),
            "formatContentStatusLine" => out(format_content_status_line(&arg(a, 0)?)),
            "formatMissingInputStatusLine" => out(format_missing_input_status_line(&arg(a, 0)?)),
            "buildConnectorStatusLines" => out(build_connector_status_lines(&arg(a, 0)?)),
            "buildConnectorResult" => out(build_connector_result::<Value>(
                &arg::<String>(a, 0)?,
                arg(a, 1)?,
                arg(a, 2)?,
            )),
            "makeFailedConnectorResult" => {
                let p = &a[0];
                out(make_failed_connector_result::<Value>(
                    FailedConnectorParams {
                        connector_id: field(p, "connectorId")?,
                        kind: field(p, "kind")?,
                        path: field(p, "path")?,
                        suite: field(p, "suite")?,
                        presence: field(p, "presence")?,
                        schema: field(p, "schema")?,
                        reason: field(p, "reason")?,
                        impact: field(p, "impact")?,
                        detail: field(p, "detail")?,
                        bytes: field(p, "bytes")?,
                        expected_revision: field(p, "expectedRevision")?,
                        actual_revision: field(p, "actualRevision")?,
                        expected_side: field(p, "expectedSide")?,
                    },
                ))
            }
            "capturedPathSet" => out(captured_path_set(context()?.as_ref())),
            "capturedLineCountFor" => out(captured_line_count_for(
                &arg::<String>(a, 0)?,
                context()?.as_ref(),
            )),
            "byteSizeOfRaw" => out(byte_size_of_raw(&super::diagrams::raw(&a[0])?)),
            "assertLoadedConnectorsAccepted" => {
                let results: Vec<ConnectorResult<Value>> = arg(a, 0)?;
                let soft = arg::<Option<Vec<String>>>(a, 1)?.unwrap_or_default();
                let soft: Vec<&str> = soft.iter().map(String::as_str).collect();
                assert_loaded_connectors_accepted(&results, &soft)?;
                Ok(Value::Null.into())
            }
            _ => Err(Fail::Harness("unknown".into())),
        }
    };
    names.contains(&name).then(run)
}

#[cfg(feature = "connectors-validate")]
pub(super) fn connectors_validate(name: &str, a: &[Value]) -> Option<Outcome> {
    use archlens_inputs::validate::*;
    let value = a.first().unwrap_or(&Value::Null);
    let at = a.get(1).and_then(Value::as_str);
    Some(match name {
        "validateConnectorChecks" => validate_connector_checks(a.first(), at.unwrap_or("checks"))
            .map_err(Fail::from)
            .and_then(super::read::out),
        // TypeScript's callers may pass a facts validator; its answers are recorded.
        "validateConnectorResult" => {
            let replayed = |facts: &Value| -> Result<Value, String> {
                Ok(super::read::replay(&a[1], serde_json::json!([facts])))
            };
            let validator = a
                .get(1)
                .is_some_and(|v| !v.is_null())
                .then_some(&replayed as _);
            validate_connector_result::<Value>(value, validator)
                .map_err(Fail::from)
                .and_then(super::read::out)
        }
        "validateRuntimeManifest" => validate_runtime_manifest(value)
            .map_err(Fail::from)
            .and_then(super::read::out),
        "validateInputsManifest" => validate_inputs_manifest(value)
            .map_err(Fail::from)
            .and_then(super::read::out),
        _ => return None,
    })
}

#[cfg(feature = "connectors-registry")]
pub(super) fn connectors_registry(name: &str, a: &[Value]) -> Option<Outcome> {
    use archlens_inputs::registry::*;
    let text = || super::read::arg::<String>(a, 0);
    Some(match name {
        "getConnector" => text().and_then(|id| super::read::out(get_connector(&id)?)),
        "findConnectorForKind" => {
            text().and_then(|kind| super::read::out(find_connector_for_kind(&kind)))
        }
        "describeConnectors" => super::read::out(describe_connectors()),
        "parseManifest" => parse_manifest(a.first().unwrap_or(&Value::Null))
            .map_err(Fail::from)
            .and_then(|parsed| {
                let (kind, manifest) = match parsed {
                    NormalizedManifest::Runtime(m) => ("runtime", serde_json::to_value(m)),
                    NormalizedManifest::Inputs(m) => ("inputs", serde_json::to_value(m)),
                };
                let manifest = manifest.map_err(|e| Fail::Harness(e.to_string()))?;
                super::read::out(serde_json::json!({ "kind": kind, "manifest": manifest }))
            }),
        _ => return None,
    })
}

#[cfg(feature = "connectors-istanbul-coverage")]
pub(super) fn istanbul_coverage(name: &str, a: &[Value]) -> Option<Outcome> {
    use archlens_core::connectors::istanbul_coverage::{
        check_parsed_coverage, extract_coverage_revision, resolve_coverage_entries,
    };
    use archlens_core::connectors::model::CoverageInput;
    use archlens_inputs::istanbul_coverage::{IstanbulCoverageRawInput, parse_istanbul_coverage};
    let context = || {
        a.get(1)
            .filter(|c| !c.is_null())
            .map(super::diagrams::capture_context)
            .transpose()
    };
    let run = || -> Outcome {
        match name {
            "extractCoverageRevision" => {
                let coverage: Option<CoverageInput> = super::read::arg(a, 0)?;
                super::read::out(extract_coverage_revision(coverage.as_ref()))
            }
            "resolveCoverageEntries" => super::read::out(resolve_coverage_entries(
                &super::read::arg(a, 0)?,
                super::read::arg(a, 1)?,
            )),
            "checkParsedCoverage" => super::read::out(check_parsed_coverage(
                super::read::arg(a, 0)?,
                context()?.as_ref(),
            )),
            "parseIstanbulCoverage" => {
                // TypeScript also takes the text or bytes on their own.
                let given = &a[0];
                let wrapped = given.get("raw").is_some();
                let optional = |key: &str| super::read::field::<Option<String>>(given, key);
                let input = IstanbulCoverageRawInput {
                    raw: super::diagrams::raw(if wrapped { &given["raw"] } else { given })?,
                    source_path: optional("sourcePath")?,
                    coverage_root: optional("coverageRoot")?,
                    revision: optional("revision")?,
                };
                super::read::out(parse_istanbul_coverage(input, context()?.as_ref()))
            }
            _ => Err(Fail::Harness("unknown".into())),
        }
    };
    [
        "extractCoverageRevision",
        "resolveCoverageEntries",
        "checkParsedCoverage",
        "parseIstanbulCoverage",
    ]
    .contains(&name)
    .then(run)
}

#[cfg(feature = "connectors-git-history")]
pub(super) fn git_history(name: &str, a: &[Value]) -> Option<Outcome> {
    use archlens_inputs::git_history::*;
    let context = || {
        a.get(1)
            .filter(|c| !c.is_null())
            .map(super::diagrams::capture_context)
            .transpose()
    };
    let run = || -> Outcome {
        match name {
            "checkHistoryData" => super::read::out(check_history_data(
                super::read::arg(a, 0)?,
                context()?.as_ref(),
                super::read::arg::<Option<String>>(a, 2)?.as_deref(),
                super::read::arg(a, 3)?,
                super::read::arg::<Option<String>>(a, 4)?.as_deref(),
            )),
            "parseGitHistory" => {
                let given = &a[0];
                let wrapped = given.get("raw").is_some();
                let input = GitHistoryRawInput {
                    raw: super::diagrams::raw(if wrapped { &given["raw"] } else { given })?,
                    source_path: super::read::field(given, "sourcePath")?,
                    revision: super::read::field(given, "revision")?,
                };
                super::read::out(parse_git_history(input, context()?.as_ref()))
            }
            _ => Err(Fail::Harness("unknown".into())),
        }
    };
    ["checkHistoryData", "parseGitHistory"]
        .contains(&name)
        .then(run)
}
