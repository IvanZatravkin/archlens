//! `change_flows_cases.json` holds a hand-written review and flows files, with what
//! `projectChangeFlows` of `dist/review/change-flows.js` and `runtimeDeltas` of
//! `dist/execution/queries.js` answered for them.
use indexmap::IndexSet;
use serde_json::{Value, json};

use super::observations::is_config_path;
use super::{AuthoredFlows, project_change_flows};
use crate::execution_queries::runtime_deltas;
use archlens_core::model::{AuthoredFlowsDocument, ReviewViewsData};

fn cases() -> Value {
    serde_json::from_str(include_str!("../change_flows_cases.json")).unwrap()
}

#[test]
fn change_flows_answer_as_typescript_does() {
    let file = cases();
    let route: IndexSet<String> = serde_json::from_value(file["routeNodeIds"].clone()).unwrap();
    for case in file["cases"].as_array().unwrap() {
        let mut data = file["data"].clone();
        for dropped in case["without"].as_array().into_iter().flatten() {
            data.as_object_mut()
                .unwrap()
                .remove(dropped.as_str().unwrap());
        }
        let data: ReviewViewsData = serde_json::from_value(data).unwrap();
        let authored = &case["authored"];
        let document: Option<AuthoredFlowsDocument> = authored
            .get("flows")
            .map(|_| serde_json::from_value(authored.clone()).unwrap());
        let given = match &document {
            Some(document) => Some(AuthoredFlows::Parsed(document)),
            None => authored.get("error").map(|error| AuthoredFlows::Refused {
                path: authored["path"].as_str().unwrap(),
                error: error.as_str().unwrap(),
            }),
        };
        let found = project_change_flows(&data, given, &route);
        assert_eq!(
            serde_json::to_value(found).unwrap(),
            case["expected"],
            "{}",
            case["name"]
        );
    }
}

#[test]
fn runtime_deltas_pair_the_routes_as_typescript_does() {
    let file = cases();
    let data: archlens_core::model::ExecutionData =
        serde_json::from_value(file["data"]["execution"].clone()).unwrap();
    let found: Vec<Value> = runtime_deltas(&data)
        .into_iter()
        .map(|d| {
            let changes = d.changes.map(|c| {
                json!({"topology": c.topology, "send": c.send, "handler": c.handler,
                       "movement": c.movement})
            });
            json!({"id": d.id, "kind": d.kind, "status": d.status,
                   "before": d.before.map(|e| &e.id), "after": d.after.map(|e| &e.id),
                   "beforeLink": d.before_link.map(|l| &l.id),
                   "afterLink": d.after_link.map(|l| &l.id), "changes": changes})
        })
        .collect();
    assert_eq!(Value::from(found), file["runtimeDeltas"]);
}

#[test]
fn config_path_uses_manifest_and_configuration_rules_not_source_names() {
    for path in [
        "src/config.rs",
        "src/config/mod.rs",
        "app_config.py",
        "src/manifest.ts",
    ] {
        assert!(!is_config_path(path), "{path}");
    }
    for path in [
        "package.json",
        "tsconfig.json",
        "pnpm-workspace.yaml",
        "Cargo.toml",
        "Cargo.lock",
        "go.mod",
        "CMakeLists.txt",
        "requirements-dev.txt",
        ".editorconfig",
        ".npmrc",
        ".env",
        ".env.local",
        "setup.cfg",
        "nginx.conf",
        "application.properties",
        "build.config.ts",
    ] {
        assert!(is_config_path(path), "{path}");
    }
}
