use std::collections::BTreeMap;

use archlens_core::UserConfig;
use archlens_core::config::parse_data_only_config;
use archlens_core::review_bundle::MeasuredInputs;
use archlens_types::{Config, Snapshot};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::execution::ExecutionOptions;

use super::assembly::{
    FullReviewInputs, ReviewBundleInputs, assemble_full_review, assemble_review_bundle,
};
use super::program::analyze_side;

/// The execution of a small project that uses every `execution` option.
fn configured_execution(limits: Value) -> archlens_core::model::ExecutionSnapshot {
    let main = "import { useEffect } from 'react';\nimport { subscribe } from 'bus';\n\
        export function start() {\n    useEffect(() => tick(), []);\n    subscribe('x', onMessage);\n    \
        return <button onClick={press} onclick={ignored}>go</button>;\n}\nfunction tick() {}\n\
        function onMessage() {}\nfunction press() {}\nfunction ignored() {}\n";
    let files = [
        ("main.tsx", main),
        (
            "cli.ts",
            "export function run(value = fallback()) { return value; }\n\
             function fallback() { return 1; }\n",
        ),
        (
            "index.html",
            "<script type=\"module\" src=\"/main.tsx\"></script>",
        ),
        (
            "tsconfig.json",
            "{\"compilerOptions\":{\"jsx\":\"preserve\"}}",
        ),
    ];
    let snapshot = Snapshot {
        files: files.map(|(k, v)| (k.into(), v.into())).into(),
        scope: "fixture".into(),
        ..Default::default()
    };
    let mut execution = json!({
        "entries": [
            {"file": "main.tsx", "symbol": "start", "kind": "browser-main"},
            {"file": "cli.ts", "symbol": "run", "kind": "node-main", "label": "CLI",
                "mode": "cli"},
            {"file": "gone.ts", "kind": "node-main"}],
        "callbacks": [{"module": "bus", "export": "subscribe", "argument": 1,
            "trigger": "bus subscribe"}],
        "callbackPresets": ["react"],
    });
    for (key, value) in limits.as_object().into_iter().flatten() {
        execution[key] = value.clone();
    }
    let options = ExecutionOptions::from_config(Some(&execution)).unwrap();
    analyze_side(&snapshot, &Config::default(), &options, false)
        .unwrap()
        .execution
}

#[test]
fn review_bundle_applies_configured_entries_and_callbacks() {
    let found = configured_execution(json!({}));
    let labels: Vec<_> = found.contexts.iter().map(|c| c.label.as_str()).collect();
    assert_eq!(labels, ["CLI", "Main", "Main"]);
    let callbacks: Vec<_> = found
        .events
        .iter()
        .filter_map(|e| e.trigger.as_deref())
        .collect();
    assert_eq!(
        callbacks,
        [
            "Configured callback contract: preset react: React useEffect",
            "Configured callback contract: preset react: React DOM prop onClick",
            "Configured callback contract: bus subscribe",
        ]
    );
    let fallback = found
        .reachable
        .iter()
        .any(|r| r.procedure_id == "cli.ts#function:fallback");
    assert!(
        fallback,
        "a configured callable runs its parameter defaults"
    );
}

#[test]
fn review_bundle_reports_the_configured_execution_limits() {
    let found =
        configured_execution(json!({"discoverHtml": false, "maxContexts": 1, "maxPasses": 1}));
    let gaps: Vec<_> = found.gaps.iter().map(|g| g.detail.as_str()).collect();
    assert_eq!(
        gaps,
        [
            "Static propagation did not converge within 1 passes. Reachability and endpoint sets are incomplete.",
            "Stopped at 1 execution contexts. More contexts may exist.",
            "Configured runtime entry is not captured: gone.ts",
        ]
    );
}

/// The report matches quoted signatures on the assumption that Rust writes no comma where a
/// destructured parameter closes; TypeScript's compiler writes `([c, d,]: …)`.
#[test]
fn signatures_close_destructured_array_parameters_without_a_comma() {
    let source = "export function lone([c, d]: [boolean, bigint]) { return c; }\n\
         export function wrapped(list: Array<([g, h]: [symbol, null]) => void>) { return list; }\n";
    let snapshot = Snapshot {
        files: [("a.ts".into(), source.into())].into(),
        ..Default::default()
    };
    let data = assemble_review_bundle(
        &snapshot,
        &snapshot,
        ReviewBundleInputs {
            config: UserConfig::default(),
            renames: BTreeMap::new(),
            title: "t".into(),
            measured: MeasuredInputs::default(),
            history: None,
            on_phase: &mut |_, _| {},
            analysis_in_workers: false,
        },
    )
    .unwrap();
    let data = serde_json::to_value(data).unwrap();
    let signature = |name: &str| {
        let id = format!("a.ts#function:{name}");
        let nodes = data["review"]["nodes"].as_array().unwrap();
        let node = nodes.iter().find(|n| n["id"] == id.as_str()).unwrap();
        node["after"]["signature"].as_str().unwrap().to_string()
    };
    let lone = signature("lone");
    assert!(lone.starts_with("([c, d]: ["), "{lone}");
    // the parameter's callback as written, and the one in the return type as printed
    let wrapped = signature("wrapped");
    assert_eq!(wrapped.matches("[g, h]: [").count(), 2, "{wrapped}");
    assert!(!wrapped.contains(",]"), "{wrapped}");
}

/// `review_bundle_case.json` holds two hand-written folder captures with a rename, a decision,
/// a diagram and a flows file, and what `assembleReviewBundle` of `dist/review/assemble.js`
/// answered for them.
#[test]
fn a_full_review_is_the_one_typescript_assembles() {
    let case: Value = serde_json::from_str(include_str!("review_bundle_case.json")).unwrap();
    fn field<T: DeserializeOwned>(case: &Value, name: &str) -> T {
        serde_json::from_value(case[name].clone()).unwrap()
    }
    let config = parse_data_only_config(&case["config"].to_string(), Some("c.json")).unwrap();
    let data = assemble_full_review(
        Some(field(&case, "base")),
        field(&case, "head"),
        FullReviewInputs {
            config: &config,
            renames: field(&case, "renames"),
            title: field(&case, "title"),
            links: Vec::new(),
            flows: Some(field(&case, "flows")),
            attach_runtime: None,
            measured: MeasuredInputs::default(),
            history: None,
            sides: None,
            on_phase: &mut |_, _| {},
        },
    )
    .unwrap();
    // A folder lists `a.ts` before `B.ts`, and the review keeps that order.
    let order: Vec<&String> = data.review.sources.head.keys().collect();
    let head: Snapshot = field(&case, "head");
    assert_eq!(order, head.inventory.unwrap().iter().collect::<Vec<_>>());
    let mut found = serde_json::to_value(&data).unwrap();
    for side in ["base", "head"] {
        let metrics = found["review"][side]["metrics"].as_object_mut().unwrap();
        metrics.remove("elapsedMs");
    }
    let mut expected = case["expected"].clone();
    number_hashes(&mut found);
    number_hashes(&mut expected);
    assert_eq!(found, expected);
}

/// Each engine computes semantic fingerprints its own way, so which of a review's are equal is
/// compared and not their values: each becomes the number of its first appearance. The fields
/// are those of `HASH_PATHS` in `scripts/rust-review-compare.cjs`.
fn number_hashes(review_data: &mut Value) {
    let mut seen: Vec<String> = Vec::new();
    let mut number = |at: Option<&mut Value>| {
        let Some(value) = at else { return };
        let Some(hash) = value
            .as_str()
            .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        else {
            return;
        };
        let index = seen.iter().position(|s| s == hash).unwrap_or_else(|| {
            seen.push(hash.to_string());
            seen.len() - 1
        });
        *value = format!("hash {index}").into();
    };
    // A fixed order, whatever order either side lists its keys in.
    for (list, field) in [
        ("nodes", "/fingerprint"),
        ("edges", "/occurrences"),
        ("files", "/semanticHash"),
    ] {
        for row in review_data["review"][list].as_array_mut().unwrap() {
            for version in ["", "/before", "/after"] {
                let at = row.pointer_mut(&format!("{version}{field}"));
                if list != "edges" {
                    number(at);
                } else if let Some(occurrences) = at.and_then(Value::as_array_mut) {
                    for occurrence in occurrences {
                        number(occurrence.get_mut("fingerprint"));
                    }
                }
            }
        }
    }
}

#[test]
fn review_bundle_reports_phases_in_the_order_of_each_command() {
    let snapshot = Snapshot {
        files: [("a.ts".into(), "export const a = 1;\n".into())].into(),
        ..Default::default()
    };
    let phases = |analysis_in_workers| {
        let mut seen = Vec::new();
        assemble_review_bundle(
            &snapshot,
            &snapshot,
            ReviewBundleInputs {
                config: UserConfig::default(),
                renames: BTreeMap::new(),
                title: "t".into(),
                measured: MeasuredInputs::default(),
                history: None,
                on_phase: &mut |phase, start| {
                    let stage = if start { "start" } else { "end" };
                    seen.push(format!("{phase}: {stage}"));
                },
                analysis_in_workers,
            },
        )
        .unwrap();
        seen
    };
    assert_eq!(
        phases(false),
        [
            "TS and execution analysis: start",
            "TS and execution analysis: end",
            "Execution/views assembly: start",
            "Execution/views assembly: end",
            "Rust graph: start",
            "Rust graph: end",
        ]
    );
    assert_eq!(
        phases(true),
        [
            "TS and execution analysis: start",
            "Rust graph: start",
            "Rust graph: end",
            "TS and execution analysis: end",
            "Execution/views assembly: start",
            "Execution/views assembly: end",
        ]
    );
}
