use std::collections::BTreeMap;

use serde_json::{Value, json};

use super::compare;
use super::fingerprint::renamed_object;
use archlens_core::config::{UserConfig, parse_data_only_config};
use archlens_core::js::json_stringify;
use archlens_core::model::Analysis;
use archlens_types::Snapshot;

#[test]
fn renamed_root_files_named_like_indices_are_listed_by_number() {
    let renames = ["b", "10", "2"].map(|name| (name.to_string(), format!("{name}.new")));
    assert_eq!(
        json_stringify(&Value::Object(renamed_object(&BTreeMap::from(renames)))),
        r#"{"2":"2.new","10":"10.new","b":"b.new"}"#
    );
}

/// Both expected values from `src/core/diff.ts`: findings by `localeCompare` of the title, and
/// the fingerprint of files sorted as "path,text" with the config as the user ordered it.
#[test]
fn findings_and_fingerprint_are_those_of_typescript() {
    let analysis = |unknowns: Value| -> Analysis {
        serde_json::from_value(json!({
            "label": "s", "diagnostics": [], "scope": "repository", "inventory": [],
            "metrics": {"files": 0, "nodes": 0, "edges": 0, "calls": 0, "resolvedCalls": 0},
            "nodes": [], "edges": [], "files": [], "unknowns": unknowns,
        }))
        .unwrap()
    };
    let gap = |detail: &str| json!({"file": "a.ts", "line": 1, "kind": "unresolved-import", "detail": detail});
    let files = [("a.ts", "x"), ("a.ts!x", "y"), ("Z.ts", "z")];
    let base_source = Snapshot {
        files: files.map(|(p, t)| (p.into(), t.into())).into(),
        ..Default::default()
    };
    let text = r#"{"maxTotalBytes": 2e7, "rules": [{"name": "r", "from": "a/**", "to": "b/**"}],
            "channels": [{"receive": {"keyArg": 0, "call": "on", "scope": "**"}, "id": "c",
                "send": {"keyArg": 0, "call": "emit", "scope": "**"}}], "include": ["**/*.ts"]}"#;
    let mut config = parse_data_only_config(text, Some("c.json")).unwrap();
    config.set_project("tsconfig.json").unwrap();
    let review = compare(
        &analysis(json!([])),
        &analysis(json!([gap("Zeta"), gap("alpha")])),
        &base_source,
        &Snapshot::default(),
        &config,
        &BTreeMap::from([("b.ts".to_string(), "a.ts".to_string())]),
    );
    let titles: Vec<&str> = review.findings.iter().map(|f| f.title.as_str()).collect();
    assert_eq!(
        titles,
        ["Unresolved import: alpha", "Unresolved import: Zeta"]
    );
    assert_eq!(review.fingerprint, "9f517409cc9c39e9dc7042da");
}

/// Expected `impact` flags and `impacted_unchanged` are what `dist/core/diff.js` returns for
/// the eight-file chain `a <- b <- c <- d <- e <- f <- g <- h`.
#[test]
fn impact_stops_at_five_steps_from_the_changed_node() {
    let names = ["a", "b", "c", "d", "e", "f", "g", "h"];
    let analysis = |a_sig: &str| -> Analysis {
        let nodes: Vec<Value> = names
            .iter()
            .map(|n| {
                let sig = if *n == "a" { a_sig } else { "() => void" };
                json!({
                    "id": format!("src/{n}.ts#{n}"), "file": format!("src/{n}.ts"),
                    "name": n, "qualifiedName": n, "kind": "function",
                    "location": {"file": format!("src/{n}.ts"), "line": 1, "endLine": 1, "column": 1},
                    "fingerprint": format!("{n}-{sig}"), "signature": sig,
                    "exported": true, "test": false, "generated": false,
                })
            })
            .collect();
        let edges: Vec<Value> = names
            .windows(2)
            .map(|w| {
                json!({
                    "id": format!("{}->{}:import", w[1], w[0]),
                    "source": format!("src/{}.ts#{}", w[1], w[1]),
                    "target": format!("src/{}.ts#{}", w[0], w[0]),
                    "kind": "import", "certainty": "resolved",
                    "evidence": [{"file": format!("src/{}.ts", w[1]), "line": 1, "endLine": 1, "column": 1}],
                })
            })
            .collect();
        let files: Vec<Value> = names
            .iter()
            .map(|n| {
                let mark = if *n == "a" { a_sig } else { "s" };
                json!({
                    "path": format!("src/{n}.ts"), "hash": mark, "semanticHash": mark,
                    "lines": 1, "exports": {}, "test": false, "generated": false,
                })
            })
            .collect();
        serde_json::from_value(json!({
            "label": "r", "diagnostics": [], "scope": "repository",
            "inventory": names.iter().map(|n| format!("src/{n}.ts")).collect::<Vec<_>>(),
            "metrics": {"files": 8, "nodes": 8, "edges": 7, "calls": 0, "resolvedCalls": 0},
            "nodes": nodes, "edges": edges, "files": files, "unknowns": [],
        }))
        .unwrap()
    };
    let review = compare(
        &analysis("(x: number) => string"),
        &analysis("(x: number | string) => string"),
        &Snapshot::default(),
        &Snapshot::default(),
        &UserConfig::default(),
        &BTreeMap::new(),
    );
    let flags: Vec<(&str, &str, bool)> = review
        .nodes
        .iter()
        .map(|n| (n.node.name.as_str(), n.status.as_str(), n.impact))
        .collect();
    assert_eq!(
        flags,
        [
            ("a", "modified", false),
            ("b", "unchanged", true),
            ("c", "unchanged", true),
            ("d", "unchanged", true),
            ("e", "unchanged", true),
            ("f", "unchanged", true),
            ("g", "unchanged", false),
            ("h", "unchanged", false),
        ]
    );
    assert_eq!(review.summary.impacted_unchanged, 5);
}
