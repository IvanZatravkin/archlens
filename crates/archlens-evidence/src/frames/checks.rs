use std::collections::HashSet;

use archlens_core::connectors::checks::normalize_slash;
use archlens_core::connectors::model::{ConnectorResult, GpuFrameFacts, GpuFramePassAnchor};
use archlens_types::EngineLocation;
use serde_json::{Value, json};

use crate::Capture;

pub(super) fn anchor_path(anchor: &GpuFramePassAnchor) -> String {
    let path = normalize_slash(&anchor.file);
    path.strip_prefix("./").unwrap_or(&path).to_string()
}

pub(super) fn anchor_verified(
    result: &ConnectorResult<GpuFrameFacts>,
    anchor: &GpuFramePassAnchor,
    capture: &Capture<'_>,
    files: &HashSet<String>,
) -> bool {
    let path = anchor_path(anchor);
    let content = &result.checks.content;
    let mismatched = content.mismatched_files.as_deref().unwrap_or_default();
    let missing = content.missing_from_capture.as_deref().unwrap_or_default();
    let Some(source) = capture.head.files.get(&path) else {
        return false;
    };
    let end_line = anchor.end_line.unwrap_or(anchor.line);
    if !files.contains(&path)
        || anchor.line == 0
        || anchor.end_line.is_some_and(|end| end < anchor.line)
        || u64::from(end_line) > source.split('\n').count() as u64
        || mismatched.iter().any(|file| file == &path)
        || missing.iter().any(|file| file == &path)
    {
        return false;
    }

    let failed = mismatched
        .iter()
        .chain(missing)
        .map(String::as_str)
        .collect::<HashSet<_>>();
    match content.status.as_str() {
        "matched" => content.matched_files == content.mapped_files && failed.is_empty(),
        "mismatch" => {
            content.matched_files.checked_add(failed.len() as u64) == Some(content.mapped_files)
        }
        _ => false,
    }
}

pub(super) fn location(anchor: &GpuFramePassAnchor, verified: bool) -> EngineLocation {
    if verified {
        EngineLocation {
            file: anchor_path(anchor),
            line: anchor.line,
            column: 1,
            end_line: anchor.end_line,
            end_column: None,
        }
    } else {
        EngineLocation {
            file: String::new(),
            line: 0,
            column: 0,
            end_line: None,
            end_column: None,
        }
    }
}

pub(super) fn anchor_attrs(attrs: &mut Value, anchor: &GpuFramePassAnchor, verified: bool) {
    attrs["anchorFile"] = json!(&anchor.file);
    attrs["anchorLine"] = json!(anchor.line);
    attrs["anchorVerified"] = json!(verified);
    if let Some(end_line) = anchor.end_line {
        attrs["anchorEndLine"] = json!(end_line);
    }
    if verified {
        attrs["joinKey"] = json!(anchor_path(anchor));
    }
}

#[cfg(test)]
mod tests {
    use archlens_core::connectors::checks::CaptureContext;
    use archlens_core::connectors::model::GpuFrameFacts;
    use archlens_core::model::{MeasuredSideResult, Sides};
    use archlens_core::review_bundle::MeasuredInputs;
    use archlens_engine::to_engine_snapshot;
    use archlens_inputs::gpu_frame::{GpuFrameRawInput, parse_gpu_frame};
    use archlens_query::EngineQuery;
    use indexmap::IndexMap;
    use serde_json::{Value, json};

    use super::super::super::{Capture, Inputs};
    use super::super::{ACCESS, PASS, SOURCE};
    use archlens_types::EngineSnapshot;
    use archlens_types::graph::ProviderOutput;

    fn frame_result(
        path: &str,
        revision: &str,
        measured: Value,
        passes: Value,
    ) -> archlens_core::connectors::model::ConnectorResult<GpuFrameFacts> {
        parse_gpu_frame(
            GpuFrameRawInput {
                raw: json!({
                    "schemaVersion": 1,
                    "revision": revision,
                    "backend": "wgpu",
                    "scope": "partial",
                    "scenario": {},
                    "measured": measured,
                    "passes": passes,
                })
                .to_string()
                .into_bytes(),
                source_path: Some(path.into()),
                revision: Some(revision.into()),
            },
            Some(&CaptureContext {
                head_revision: Some("current".into()),
                captured_files: Some(IndexMap::from([(
                    "src/lib.rs".into(),
                    "fn main() {}\n".into(),
                )])),
                ..CaptureContext::default()
            }),
        )
    }

    fn frame_fixture() -> (EngineSnapshot, MeasuredInputs) {
        let mut head = to_engine_snapshot(&Default::default(), &Default::default());
        head.revision = Some("current".into());
        head.inventory.push("src/lib.rs".into());
        head.files
            .insert("src/lib.rs".into(), "fn main() {}\n".into());

        let measured = MeasuredInputs {
            gpu_frame: Some(Sides {
                base: None,
                head: Some(MeasuredSideResult::Many(vec![
                    frame_result(
                        "captures/first.json",
                        "current",
                        json!({
                            "passCounts": true,
                            "timestamps": true,
                            "resourceAccesses": true,
                        }),
                        json!([{
                            "id": "same",
                            "kind": "render-pass",
                            "recordedOps": 0,
                            "encodedPasses": 2,
                            "durationUs": 10.5,
                            "accesses": [
                                {"resource": "texture-a", "mode": "sample", "slot": "0"},
                                {"resource": "buffer-b", "mode": "storage-read", "version": "v1"},
                            ],
                            "anchor": {"file": "src/lib.rs", "line": 1, "endLine": 1},
                        }]),
                    ),
                    frame_result(
                        "captures/second.json",
                        "current",
                        json!({
                            "passCounts": true,
                            "timestamps": true,
                            "resourceAccesses": false,
                        }),
                        json!([{
                            "id": "same",
                            "kind": "copy",
                            "anchor": {"file": "missing.rs", "line": 1},
                        }]),
                    ),
                    frame_result(
                        "captures/stale.json",
                        "stale",
                        json!({
                            "passCounts": true,
                            "timestamps": true,
                            "resourceAccesses": false,
                        }),
                        json!([{
                            "id": "same",
                            "kind": "present",
                            "recordedOps": 99,
                            "durationUs": 99.0,
                            "anchor": {"file": "src/lib.rs", "line": 1},
                        }]),
                    ),
                    frame_result(
                        "captures/abbreviated.json",
                        "curr",
                        json!({
                            "passCounts": true,
                            "timestamps": true,
                            "resourceAccesses": true,
                        }),
                        json!([{
                            "id": "abbreviated",
                            "kind": "render-pass",
                            "recordedOps": 1,
                            "encodedPasses": 1,
                            "durationUs": 1.5,
                            "accesses": [
                                {"resource": "texture-c", "mode": "storage-write"},
                            ],
                            "anchor": {"file": "src/lib.rs", "line": 1},
                        }]),
                    ),
                ])),
            }),
            ..MeasuredInputs::default()
        };
        (head, measured)
    }

    fn collect_fixture(head: &EngineSnapshot, measured: &MeasuredInputs) -> ProviderOutput {
        (SOURCE.collect)(&Capture {
            head,
            code: &[],
            inputs: Inputs {
                history: None,
                measured: Some(measured),
                runtime: None,
                changed: None,
                extra: None,
            },
        })
        .unwrap()
        .unwrap()
    }

    fn assert_access_rows(output: &ProviderOutput) {
        let access_rows = output
            .entities
            .iter()
            .filter(|row| row.subkind.as_deref() == Some(ACCESS.kind))
            .collect::<Vec<_>>();
        assert_eq!(access_rows.len(), 3);
        assert_ne!(access_rows[0].id, access_rows[1].id);
        assert_ne!(access_rows[1].id, access_rows[2].id);
        assert_eq!(
            access_rows[0].attrs.as_ref().unwrap()["resource"],
            "texture-a"
        );
        assert_eq!(
            access_rows[1].attrs.as_ref().unwrap()["resource"],
            "buffer-b"
        );
        assert_eq!(
            access_rows[2].attrs.as_ref().unwrap()["resource"],
            "texture-c"
        );
        assert_eq!(
            access_rows[2].attrs.as_ref().unwrap()["captureId"],
            "capture-3:captures/abbreviated.json"
        );
    }

    fn assert_pass_rows(head: &EngineSnapshot, output: ProviderOutput) {
        let result = super::super::super::engine(head, vec![output])
            .query_all(&json!([["extensions", {"kind": PASS.kind}]]))
            .unwrap();
        assert_eq!(result.items.len(), 3);
        let row = |capture_id: &str| {
            result
                .items
                .iter()
                .find(|item| {
                    item.attrs
                        .as_ref()
                        .and_then(|attrs| attrs["captureId"].as_str())
                        == Some(capture_id)
                })
                .unwrap_or_else(|| panic!("missing GPU pass for {capture_id}"))
        };
        let first = row("capture-0:captures/first.json");
        let first_attrs = first.attrs.as_ref().unwrap();
        assert_eq!(first_attrs["passId"], "same");
        assert_eq!(first_attrs["backend"], "wgpu");
        assert_eq!(first_attrs["scope"], "partial");
        assert_eq!(first_attrs["recordedOpsCount"], 0);
        assert_eq!(first_attrs["encodedPassesCount"], 2);
        assert_eq!(first_attrs["durationUs"], 10.5);
        assert_eq!(first_attrs["anchorVerified"], true);
        assert_eq!(first_attrs["joinKey"], "src/lib.rs");

        let abbreviated = row("capture-3:captures/abbreviated.json");
        let abbreviated_attrs = abbreviated.attrs.as_ref().unwrap();
        assert_eq!(abbreviated_attrs["captureRevision"], "curr");
        assert_eq!(abbreviated_attrs["passId"], "abbreviated");
        assert_eq!(abbreviated_attrs["anchorVerified"], true);
        assert_eq!(abbreviated_attrs["joinKey"], "src/lib.rs");

        let second = row("capture-1:captures/second.json");
        let second_attrs = second.attrs.as_ref().unwrap();
        assert_eq!(second_attrs["anchorVerified"], false);
        assert!(second_attrs.get("joinKey").is_none());
        assert!(second_attrs.get("recordedOpsCount").is_none());
        assert!(second_attrs.get("encodedPassesCount").is_none());
        assert!(second_attrs.get("durationUs").is_none());
        assert!(!result.items.iter().any(|item| {
            item.attrs
                .as_ref()
                .and_then(|attrs| attrs["captureId"].as_str())
                == Some("capture-2:captures/stale.json")
        }));
        for detail in [
            "missing.rs",
            "recordedOpsCount",
            "encodedPassesCount",
            "durationUs",
        ] {
            assert!(
                result
                    .limits
                    .iter()
                    .any(|limit| limit.detail.contains(detail)),
                "missing named GPU frame gap for {detail}: {:?}",
                result.limits
            );
        }
        assert!(
            result
                .limits
                .iter()
                .any(|limit| limit.detail.contains("captures/stale.json"))
        );
    }

    #[test]
    fn one_query_keeps_capture_pass_and_access_rows_with_measured_values_and_named_gaps() {
        let (head, measured) = frame_fixture();
        let output = collect_fixture(&head, &measured);
        assert_access_rows(&output);
        assert_pass_rows(&head, output);
    }
}
