use archlens_core::connectors::checks::CaptureContext;
use archlens_core::connectors::runtime::RuntimeInputFacts;
use archlens_core::review_bundle::MeasuredInputs;
use archlens_engine::to_engine_snapshot;
use archlens_inputs::istanbul_coverage::{IstanbulCoverageRawInput, parse_istanbul_coverage};
use archlens_inputs::runtime::{RuntimeBundleRawInput, RuntimeRawInput, parse_runtime_inputs};
use archlens_inputs::{
    load::{ReadRequest, load_manifest},
    registry::parse_manifest,
};
use archlens_query::EngineQuery;
use archlens_types::graph::ProviderOutput;
use archlens_types::{EngineEntity, Snapshot};
use indexmap::IndexMap;
use serde_json::{Value, json};

use super::super::{Capture, Inputs, engine};
use super::{COVERAGE, SOURCE};

fn flat_runtime(
    with_profile: bool,
    shared_revision: Option<&str>,
    coverage_revision: Option<&str>,
    source: &str,
    context: &CaptureContext,
) -> archlens_core::connectors::model::ConnectorResult<RuntimeInputFacts> {
    let hash = "a".repeat(64);
    let mut coverage = json!({"kind":"v8-coverage", "path":"coverage.json", "sha256":hash.clone()});
    if let Some(revision) = coverage_revision {
        coverage["revision"] = json!(revision);
    }
    let mut inputs = vec![
        coverage,
        json!({"kind":"bundle", "path":"app.js", "sha256":hash.clone()}),
    ];
    if with_profile {
        inputs.insert(
            0,
            json!({"kind":"cpuprofile", "path":"profile.json", "sha256":hash, "revision":"rev1"}),
        );
    }
    let mut raw_manifest = json!({"schemaVersion":1, "inputs":inputs});
    if let Some(revision) = shared_revision {
        raw_manifest["revision"] = json!(revision);
    }
    let manifest = parse_manifest(&raw_manifest).unwrap();
    let read = |request: ReadRequest<'_>| {
        let raw = match request.path.rsplit('/').next().unwrap_or(request.path) {
            "profile.json" => br#"{"nodes":[{"id":1,"callFrame":{"functionName":"f","url":"app.js","lineNumber":0,"columnNumber":0}}],"samples":[1],"timeDeltas":[10]}"#.to_vec(),
            "coverage.json" => br#"{"result":[]}"#.to_vec(),
            "app.js" => source.as_bytes().to_vec(),
            _ => panic!("unexpected input path {}", request.path),
        };
        Ok(raw)
    };
    load_manifest(manifest, "/repo/inputs.json", "/repo", Some(context), &read)
        .unwrap()
        .runtime
        .unwrap()
}

pub(super) fn ts_entity(
    id: &str,
    kind: &str,
    subkind: &str,
    name: &str,
    qualified_name: Option<&str>,
    (file, line, col, end_line, end_col): (&str, u32, u32, u32, u32),
) -> EngineEntity {
    serde_json::from_value(json!({
        "id": id,
        "provider": "typescript",
        "kind": kind,
        "subkind": subkind,
        "name": name,
        "qualifiedName": qualified_name,
        "location": {
            "file": file, "line": line, "column": col,
            "endLine": end_line, "endColumn": end_col
        },
        "certainty": "syntax"
    }))
    .unwrap()
}

pub(super) fn run_v8(
    files: &[(&str, &str)],
    entities: Vec<EngineEntity>,
    coverage: Value,
    bundles: Vec<RuntimeBundleRawInput>,
) -> archlens_query::QueryResult {
    let mut snapshot = Snapshot {
        revision: Some("rev1".into()),
        files: files
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect(),
        ..Snapshot::default()
    };
    snapshot.inventory = Some(files.iter().map(|(k, _)| (*k).to_string()).collect());
    let head = to_engine_snapshot(&snapshot, &Default::default());
    let context = CaptureContext {
        head_revision: Some("rev1".into()),
        captured_files: Some(
            files
                .iter()
                .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
                .collect::<IndexMap<_, _>>(),
        ),
        ..CaptureContext::default()
    };
    let manifest_bundles: Vec<_> = bundles
        .iter()
        .map(|b| {
            let mut obj = json!({"bundlePath": b.bundle_path});
            if let Some(map) = &b.source_map_path {
                obj["sourceMapPath"] = json!(map);
            }
            obj
        })
        .collect();
    let runtime = parse_runtime_inputs(
        RuntimeRawInput {
            manifest: json!({
                "schemaVersion": 1,
                "revision": "rev1",
                "cpuProfilePath": "p.cpuprofile",
                "coveragePath": "coverage.json",
                "bundles": manifest_bundles,
            }),
            cpu_profile_raw: br#"{"nodes":[],"samples":[]}"#.to_vec(),
            coverage_raw: Some(serde_json::to_vec(&coverage).unwrap()),
            bundles,
            ..RuntimeRawInput::default()
        },
        Some(&context),
    )
    .unwrap();
    let code = [ProviderOutput {
        provider: "typescript".into(),
        entities,
        collected: ["declaration".into(), "member".into()].into(),
        ..ProviderOutput::default()
    }];
    let capture = Capture {
        head: &head,
        code: &code,
        inputs: Inputs {
            history: None,
            measured: None,
            runtime: Some(&runtime),
            changed: None,
            extra: None,
        },
    };
    let output = (SOURCE.collect)(&capture).unwrap().unwrap();
    let mut outputs = Vec::from(code);
    outputs.push(output);
    engine(&head, outputs)
        .query_all(&json!([["extensions", {"kind": COVERAGE.kind}]]))
        .unwrap()
}

pub(super) fn bundle_input(
    path: &str,
    js: &str,
    map: Option<(String, Value)>,
) -> RuntimeBundleRawInput {
    match map {
        Some((map_path, map_val)) => RuntimeBundleRawInput {
            bundle_path: path.into(),
            source_map_path: Some(map_path),
            bundle_raw: Some(js.as_bytes().to_vec()),
            source_map_raw: Some(serde_json::to_vec(&map_val).unwrap()),
            ..RuntimeBundleRawInput::default()
        },
        None => RuntimeBundleRawInput {
            bundle_path: path.into(),
            bundle_raw: Some(js.as_bytes().to_vec()),
            source_map_missing_reason: Some("missing".into()),
            ..RuntimeBundleRawInput::default()
        },
    }
}

#[test]
fn istanbul_emits_line_coverage_from_statements_and_omits_when_absent() {
    let src = "function f() {\n  const a = 1;\n  const b = 2;\n}\n";
    let snapshot = Snapshot {
        revision: Some("rev1".into()),
        files: [
            ("src/f.ts".into(), src.into()),
            ("src/g.ts".into(), src.into()),
            ("src/h.ts".into(), src.into()),
        ]
        .into(),
        inventory: Some(vec![
            "src/f.ts".into(),
            "src/g.ts".into(),
            "src/h.ts".into(),
        ]),
        ..Snapshot::default()
    };
    let head = to_engine_snapshot(&snapshot, &Default::default());
    let context = CaptureContext {
        head_revision: Some("rev1".into()),
        captured_files: Some(snapshot.files.clone().into_iter().collect()),
        ..CaptureContext::default()
    };
    let raw = json!({
        "src/f.ts": {
            "fnMap": {"0": {"loc": {"start": {"line": 1, "column": 0}, "end": {"line": 4, "column": 1}}}},
            "f": {"0": 2},
            "statementMap": {
                "0": {"start": {"line": 2, "column": 2}, "end": {"line": 2, "column": 14}},
                "1": {"start": {"line": 3, "column": 2}, "end": {"line": 3, "column": 14}}
            },
            "s": {"0": 2, "1": 0}
        },
        "src/g.ts": {
            "fnMap": {"0": {"loc": {"start": {"line": 1, "column": 0}, "end": {"line": 4, "column": 1}}}},
            "f": {"0": 5},
            "s": {}
        },
        "src/h.ts": {
            "fnMap": {"0": {"loc": {"start": {"line": 1, "column": 0}, "end": {"line": 4, "column": 1}}}},
            "f": {"0": 2},
            "statementMap": {
                "0": {"start": {"line": 2, "column": 2}, "end": {"line": 2, "column": 14}},
                "1": {"start": {"line": 3}, "end": {"line": 3, "column": 14}}
            },
            "s": {"0": 2, "1": 0}
        }
    });
    let cov = parse_istanbul_coverage(
        IstanbulCoverageRawInput {
            raw: serde_json::to_vec(&raw).unwrap(),
            revision: Some("rev1".into()),
            ..IstanbulCoverageRawInput::default()
        },
        Some(&context),
    );
    let code = [ProviderOutput {
        provider: "typescript".into(),
        entities: vec![
            ts_entity(
                "ts:f",
                "declaration",
                "function",
                "f",
                None,
                ("src/f.ts", 1, 1, 4, 2),
            ),
            ts_entity(
                "ts:g",
                "declaration",
                "function",
                "f",
                None,
                ("src/g.ts", 1, 1, 4, 2),
            ),
            ts_entity(
                "ts:h",
                "declaration",
                "function",
                "f",
                None,
                ("src/h.ts", 1, 1, 4, 2),
            ),
        ],
        collected: ["declaration".into()].into(),
        ..ProviderOutput::default()
    }];
    let measured = MeasuredInputs {
        coverage: Some(cov),
        ..MeasuredInputs::default()
    };
    let capture = Capture {
        head: &head,
        code: &code,
        inputs: Inputs {
            history: None,
            measured: Some(&measured),
            runtime: None,
            changed: None,
            extra: None,
        },
    };
    let output = (SOURCE.collect)(&capture).unwrap().unwrap();
    let mut outputs = Vec::from(code);
    outputs.push(output);
    let res = engine(&head, outputs)
        .query_all(&json!([["extensions", {"kind": COVERAGE.kind}]]))
        .unwrap();
    let by_key: IndexMap<&str, &Value> = res
        .items
        .iter()
        .map(|e| {
            let a = e.attrs.as_ref().unwrap();
            (a["joinKey"].as_str().unwrap(), a)
        })
        .collect();
    assert_line_totals(&by_key);
}

fn assert_line_totals(by_key: &IndexMap<&str, &Value>) {
    assert_eq!(by_key["ts:f"]["coveredLines"], 1);
    assert_eq!(by_key["ts:f"]["executableLines"], 2);
    assert!(by_key["ts:g"].get("coveredLines").is_none());
    assert!(by_key["ts:g"].get("executableLines").is_none());
    assert_eq!(by_key["ts:h"]["hits"], 2);
    assert!(by_key["ts:h"].get("coveredLines").is_none());
    assert!(by_key["ts:h"].get("executableLines").is_none());
}

#[test]
fn unversioned_flat_coverage_stays_unmeasured_with_or_without_a_profile() {
    let src = "function f() {}";
    let snapshot = Snapshot {
        revision: Some("rev1".into()),
        files: [("app.js".into(), src.into())].into(),
        inventory: Some(vec!["app.js".into()]),
        ..Snapshot::default()
    };
    let head = to_engine_snapshot(&snapshot, &Default::default());
    let context = CaptureContext {
        head_revision: Some("rev1".into()),
        captured_files: Some(snapshot.files.clone().into_iter().collect()),
        ..CaptureContext::default()
    };
    let code = [ProviderOutput {
        provider: "typescript".into(),
        entities: vec![ts_entity(
            "ts:f",
            "declaration",
            "function",
            "f",
            None,
            ("app.js", 1, 1, 1, 16),
        )],
        collected: ["declaration".into()].into(),
        ..ProviderOutput::default()
    }];
    for with_profile in [true, false] {
        let runtime = flat_runtime(with_profile, None, None, src, &context);
        let capture = Capture {
            head: &head,
            code: &code,
            inputs: Inputs {
                history: None,
                measured: None,
                runtime: Some(&runtime),
                changed: None,
                extra: None,
            },
        };
        let v8 = (SOURCE.collect)(&capture).unwrap().unwrap();
        assert!(v8.entities.is_empty());
        assert_eq!(v8.limits.len(), 1);
        if with_profile {
            assert_eq!(runtime.checks.revision.status, "matched");
            let cpu = (crate::cpu::SOURCE.collect)(&capture).unwrap().unwrap();
            assert!(cpu.entities.iter().any(|entity| {
                entity
                    .attrs
                    .as_ref()
                    .is_some_and(|attrs| attrs["joinKey"] == "ts:f")
            }));
        }
    }

    let shared = flat_runtime(false, Some("rev1"), None, src, &context);
    assert_eq!(
        shared
            .facts
            .as_ref()
            .unwrap()
            .coverage_revision
            .as_ref()
            .unwrap()
            .status,
        "matched"
    );
    let mut override_context = context.clone();
    override_context.allow_revision_mismatch = true;
    let overridden = flat_runtime(false, Some("rev1"), Some("rev0"), src, &override_context);
    let revision = overridden
        .facts
        .as_ref()
        .unwrap()
        .coverage_revision
        .as_ref()
        .unwrap();
    assert_eq!(revision.status, "mismatch");
    assert_eq!(revision.actual_revision.as_deref(), Some("rev0"));
}
