use archlens_core::connectors::{
    checks::CaptureContext, model::ConnectorResult, runtime::RuntimeInputFacts,
};
use archlens_engine::to_engine_snapshot;
use archlens_inputs::runtime::{RuntimeBundleRawInput, RuntimeRawInput, parse_runtime_inputs};
use archlens_query::EngineQuery;
use archlens_types::EngineSnapshot;
use serde_json::json;

use super::{Capture, EngineEntity, ProviderOutput, SOURCE};
use crate::{Inputs, engine};

fn function(name: &str, column: u32, end: u32) -> EngineEntity {
    serde_json::from_value(json!({
        "id": name, "name": name, "kind": "declaration", "subkind": "function",
        "provider": "typescript", "certainty": "syntax",
        "location": {"file":"app.js", "line":1, "column":column, "endLine":1, "endColumn":end}
    }))
    .unwrap()
}

fn runtime_input(source: &str, head: &EngineSnapshot) -> ConnectorResult<RuntimeInputFacts> {
    let frame = |name: &str, url: &str, column: i32| {
        json!({
            "functionName": name, "url": url, "lineNumber": 0, "columnNumber": column,
        })
    };
    let profile = json!({
        "nodes": [
            {"id":1,"callFrame":frame("a","app.js",0),"children":[2]},
            {"id":2,"callFrame":frame("b","out.js",0)},
            {"id":3,"callFrame":frame("b","app.js",18)},
            {"id":4,"callFrame":frame("a","app.js",18)},
            {"id":5,"callFrame":frame("","app.js",18)},
            {"id":6,"callFrame":frame("b","out.js",-1)},
        ],
        "samples":    [2, 3, 2, 4, 5, 6, 99, 1, 1, 1, 1],
        "timeDeltas": [7, 0, 5, 9, 8, 4, 11, -1, null, "3"]
    });
    parse_runtime_inputs(RuntimeRawInput {
        manifest: json!({
            "schemaVersion":1, "revision":"current", "cpuProfilePath":"profile.json",
            "bundles":[{"bundlePath":"app.js"},{"bundlePath":"out.js","sourceMapPath":"out.js.map"}]
        }),
        cpu_profile_raw: profile.to_string().into_bytes(),
        bundles: vec![
            RuntimeBundleRawInput {
                bundle_path: "app.js".into(),
                bundle_raw: Some(source.as_bytes().to_vec()),
                ..Default::default()
            },
            RuntimeBundleRawInput {
                bundle_path: "out.js".into(),
                source_map_path: Some("out.js.map".into()),
                source_map_raw: Some(br#"{"version":3,"sources":["app.js"],"mappings":"AAAkB"}"#.to_vec()),
                ..Default::default()
            },
        ],
        ..Default::default()
    }, Some(&CaptureContext { head_revision: head.revision.clone(), ..Default::default() })).unwrap()
}

#[test]
fn query_sums_only_paired_leaf_time_at_the_right_same_line_function() {
    // The second declaration starts at UTF-16 offset 18, mapped from offset 0 in out.js.
    let source = "function a(){'😀'}function b(){}";
    let mut head = to_engine_snapshot(&Default::default(), &Default::default());
    head.revision = Some("current".into());
    head.files.insert("app.js".into(), source.into());
    let code = ProviderOutput {
        provider: "typescript".into(),
        entities: vec![function("a", 1, 19), function("b", 19, 33)],
        collected: ["declaration".into()].into(),
        ..ProviderOutput::default()
    };
    let runtime = runtime_input(source, &head);
    let mut capture = Capture {
        head: &head,
        code: &[code],
        inputs: Inputs {
            history: None,
            measured: None,
            runtime: None,
            changed: None,
            extra: None,
        },
    };
    assert!((SOURCE.collect)(&capture).unwrap().is_none());
    capture.inputs.runtime = Some(&runtime);
    let output = (SOURCE.collect)(&capture).unwrap().unwrap();
    let result = engine(&head, vec![output])
        .query_all(&json!([["extensions", {"kind":"cpu-profile-by-function"}]]))
        .unwrap();
    let mut linked = Vec::new();
    let mut unlinked = Vec::new();
    for item in &result.items {
        let attrs = item.attrs.as_ref().unwrap();
        if attrs.get("joinKey").is_some() {
            linked.push(attrs);
        } else {
            unlinked.push(attrs["selfUs"].as_u64().unwrap());
        }
    }
    assert_eq!(linked, [&json!({"joinKey":"b","selfUs":12,"samples":3})]);
    unlinked.sort_unstable();
    assert_eq!(unlinked, [4, 8, 9, 11]);
    for detail in ["Unlinked CPU samples for a", "4 CPU samples lack"] {
        assert!(
            result
                .limits
                .iter()
                .any(|gap| gap.provider == "cpu-profile" && gap.detail.contains(detail)),
            "missing {detail} in {:?}",
            result.limits
        );
    }

    let mut changed = head.clone();
    changed.files.insert("app.js".into(), format!("{source} "));
    capture.head = &changed;
    let different_text = (SOURCE.collect)(&capture).unwrap().unwrap();
    let measured = different_text
        .entities
        .iter()
        .find_map(|row| {
            let attrs = row.attrs.as_ref()?;
            (attrs["joinKey"] == "b").then_some(attrs)
        })
        .unwrap();
    assert_eq!(measured["samples"], 2);

    let mut other = head.clone();
    other.revision = Some("different".into());
    capture.head = &other;
    let stale = (SOURCE.collect)(&capture).unwrap().unwrap();
    assert!(stale.entities.is_empty());
    assert!(
        stale
            .limits
            .iter()
            .any(|limit| limit.detail.contains("revision"))
    );

    let mut ambiguous = runtime.clone();
    let bundles = &mut ambiguous.facts.as_mut().unwrap().bundles;
    let mut duplicate = bundles[1].clone();
    duplicate.bundle_path.push_str("?other");
    bundles.push(duplicate);
    capture.head = &head;
    capture.inputs.runtime = Some(&ambiguous);
    let tied = (SOURCE.collect)(&capture).unwrap().unwrap();
    let direct = tied
        .entities
        .iter()
        .filter_map(|item| item.attrs.as_ref())
        .find(|attrs| attrs["joinKey"] == "b")
        .unwrap();
    assert_eq!(direct, &json!({"joinKey":"b","selfUs":0,"samples":1}));
    let mut file_scoped_runtime = ambiguous.clone();
    file_scoped_runtime.facts.as_mut().unwrap().cpu_profile = json!({
        "nodes": (1..=4).map(|id| json!({"id":id,"callFrame":{
            "functionName":format!("unknown-{id}"),"url":"app.js",
            "lineNumber":0,"columnNumber":0
        }})).collect::<Vec<_>>(),
        "samples": [1, 2, 3, 4], "timeDeltas": [2, 3, 5, 7]
    });
    capture.inputs.runtime = Some(&file_scoped_runtime);
    let file_scoped = (SOURCE.collect)(&capture).unwrap().unwrap();
    assert_eq!(file_scoped.limits.len(), 4);
    for id in 1..=4 {
        assert!(file_scoped.limits.iter().any(|limit| {
            limit.detail.contains(&format!("unknown-{id}")) && limit.detail.contains("app.js")
        }));
    }
}

#[test]
fn the_name_cannot_disambiguate_a_tie_or_select_an_outer_function() {
    let outer = function("a", 1, 40);
    let inner = function("b", 12, 28);
    let mut member = function("c", 12, 28);
    member.kind = "member".into();
    let at = &inner.location;
    assert_eq!(super::innermost(&[&outer, &inner], at, "b"), Some(&inner));
    assert!(super::innermost(&[&outer, &inner], at, "a").is_none());
    assert!(super::innermost(&[&inner, &member], at, "b").is_none());
}
