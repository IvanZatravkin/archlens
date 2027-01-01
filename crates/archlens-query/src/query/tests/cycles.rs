use archlens_engine::graph::Engine;
use archlens_types::graph::attach::{Family, JoinKey};
use archlens_types::graph::{ProviderOutput, SnapshotFacts};
use archlens_types::{EngineEntity, EngineLimit, EngineLocation, EngineRelation};
use serde_json::{Value, json};

use super::super::{EngineQuery, QueryResult};

fn module_id(file: &str) -> String {
    format!("module:{file}")
}

fn module(file: &str) -> EngineEntity {
    serde_json::from_value(json!({
        "id": module_id(file),
        "kind": "module",
        "subkind": "typescript",
        "provider": "typescript",
        "name": file,
        "location": {"file": file, "line": 1, "column": 1},
        "certainty": "syntax",
    }))
    .expect("module")
}

fn import(source: &str, target: &str, line: u32, attrs: Value) -> EngineRelation {
    serde_json::from_value(json!({
        "kind": "imports",
        "from": module_id(source),
        "to": module_id(target),
        "provider": "typescript",
        "location": {"file": source, "line": line, "column": 1, "endLine": line, "endColumn": 8},
        "certainty": "resolved",
        "resolved": true,
        "attrs": attrs,
    }))
    .expect("import")
}

fn engine(files: &[&str], relations: Vec<EngineRelation>, imports_collected: bool) -> Engine {
    let mut collected = vec!["module"];
    if imports_collected {
        collected.push("imports");
    }
    let output = ProviderOutput {
        provider: "typescript".into(),
        entities: files.iter().map(|file| module(file)).collect(),
        relations,
        collected: collected.into_iter().map(str::to_string).collect(),
        universe: files.iter().map(|file| (*file).into()).collect(),
        source_globs: vec!["**/*.ts".into()],
        ..ProviderOutput::default()
    };
    Engine::new(vec![output], SnapshotFacts::default())
}

fn query(options: Value) -> Value {
    json!([["files", "src/*.ts"], ["cycles", options]])
}

fn cycles(result: &QueryResult) -> Vec<&Value> {
    result
        .items
        .iter()
        .map(|entity| entity.attrs.as_ref().expect("cycle attrs"))
        .collect()
}

#[test]
fn grouping_can_create_a_cycle_from_cross_file_imports() {
    let files = ["src/a1.ts", "src/a2.ts", "src/b1.ts", "src/b2.ts"];
    let edges = vec![
        import("src/a1.ts", "src/b1.ts", 3, json!({})),
        import("src/b2.ts", "src/a2.ts", 7, json!({})),
    ];
    let options = json!({"groups": {
        "src/a1.ts": "left", "src/a2.ts": "left",
        "src/b1.ts": "right", "src/b2.ts": "right"
    }});
    let result = engine(&files, edges, true)
        .query_all(&query(options))
        .expect("grouped query");
    let found = cycles(&result);
    assert_eq!(found.len(), 1);
    assert_eq!(found[0]["owner"], Value::Null);
    assert_eq!(found[0]["members"], json!(["left", "right"]));
    assert_eq!(found[0]["path"], json!(["left", "right", "left"]));
    assert_eq!(found[0]["hops"][0]["sites"][0]["source"], "src/a1.ts");
    assert_eq!(found[0]["hops"][1]["sites"][0]["target"], "src/a2.ts");
}

#[test]
fn owner_boundaries_drop_cross_owner_edges_and_keep_partition_order() {
    let files = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"];
    let edges = vec![
        import("src/a.ts", "src/b.ts", 1, json!({})),
        import("src/b.ts", "src/a.ts", 2, json!({})),
        import("src/c.ts", "src/d.ts", 3, json!({})),
        import("src/d.ts", "src/c.ts", 4, json!({})),
    ];
    let options = json!({"owners": {
        "src/a.ts": "zeta", "src/b.ts": "alpha",
        "src/c.ts": "alpha", "src/d.ts": "alpha"
    }});
    let result = engine(&files, edges, true)
        .query_all(&query(options))
        .expect("owner query");
    let found = cycles(&result);
    assert_eq!(found.len(), 1);
    assert_eq!(found[0]["owner"], "alpha");
    assert_eq!(found[0]["members"], json!(["src/c.ts", "src/d.ts"]));
    let left_out: Vec<_> = result
        .limits
        .iter()
        .filter(|limit| limit.kind == "cross-owner-imports")
        .map(|limit| limit.detail.as_str())
        .collect();
    assert_eq!(
        left_out,
        [
            "left out 2 imports between modules of different owners; a cycle across owners is not reported"
        ]
    );
}

#[test]
fn only_real_self_imports_form_single_file_cycles() {
    let files = ["src/a.ts"];
    let edges = vec![import("src/a.ts", "src/a.ts", 4, json!({}))];
    let source = engine(&files, edges, true);
    assert!(
        source
            .query_all(&query(json!({})))
            .expect("default")
            .items
            .is_empty()
    );
    let result = source
        .query_all(&query(json!({"self": true})))
        .expect("self query");
    assert_eq!(cycles(&result)[0]["path"], json!(["src/a.ts", "src/a.ts"]));

    let grouped = engine(
        &["src/a.ts", "src/b.ts", "outside.ts"],
        vec![
            import("src/a.ts", "src/b.ts", 1, json!({})),
            import("src/b.ts", "src/a.ts", 2, json!({})),
        ],
        true,
    );
    let options = json!({"groups": {"src/a.ts": "same", "src/b.ts": "same"}, "self": true});
    assert!(
        grouped
            .query_all(&query(options))
            .expect("grouped")
            .items
            .is_empty()
    );
}

#[test]
fn ties_choose_the_lexical_route_and_keep_every_located_site() {
    let files = [
        "src/a.ts", "src/b.ts", "src/c.ts", "src/e.ts", "src/f.ts", "src/g.ts", "src/h.ts",
    ];
    let edges = vec![
        import("src/a.ts", "src/b.ts", 9, json!({})),
        import("src/a.ts", "src/b.ts", 2, json!({})),
        import("src/a.ts", "src/b.ts", 2, json!({})),
        import("src/b.ts", "src/a.ts", 5, json!({})),
        import("src/a.ts", "src/c.ts", 1, json!({})),
        import("src/c.ts", "src/a.ts", 1, json!({})),
        import("src/e.ts", "src/f.ts", 1, json!({"erased": true})),
        import("src/f.ts", "src/e.ts", 1, json!({})),
        import("src/g.ts", "src/h.ts", 1, json!({"typeOnly": true})),
        import("src/h.ts", "src/g.ts", 1, json!({})),
    ];
    let source = engine(&files, edges, true);
    let result = source.query_all(&query(json!({}))).expect("cycles query");
    let repeated = source
        .query_all(&query(json!({})))
        .expect("repeated cycles query");
    let found = cycles(&result);
    assert_eq!(found.len(), 1);
    assert_eq!(
        found[0]["path"],
        json!(["src/a.ts", "src/b.ts", "src/a.ts"])
    );
    assert_eq!(
        result.items[0].name.as_deref(),
        Some("src/a.ts → src/b.ts → src/a.ts")
    );
    assert_eq!(result.items[0].location.line, 2);
    assert_eq!(result.items[0].id, repeated.items[0].id);
    let sites = found[0]["hops"][0]["sites"].as_array().expect("sites");
    assert_eq!(sites.len(), 3);
    assert_eq!(
        sites
            .iter()
            .map(|site| site["location"]["line"].as_u64())
            .collect::<Vec<_>>(),
        vec![Some(2), Some(2), Some(9)]
    );
}

#[test]
fn empty_answers_keep_import_gaps_and_prior_unmeasured_items() {
    let family = Family {
        kind: "test-by-file",
        provider: "test-results",
        key: JoinKey::File,
        link_roles: &[],
    };
    let source = engine(&["src/a.ts"], Vec::new(), false).with_families([family]);
    let query = json!([
        ["files", "src/*.ts"],
        ["attach", {"kind": "test-by-file", "as": "tests"}],
        ["cycles"]
    ]);
    let result = source.query_all(&query).expect("empty cycles query");
    assert!(result.items.is_empty());
    assert!(
        result
            .limits
            .iter()
            .any(|limit| { limit.kind == "not-collected" && limit.detail.contains("imports") })
    );
    assert_eq!(result.unmeasured.len(), 1);
    assert_eq!(result.unmeasured[0].ids, vec!["module:src/a.ts"]);
}

#[test]
fn empty_answers_keep_unresolved_and_uncaptured_import_targets() {
    let at = EngineLocation {
        file: "src/a.ts".into(),
        line: 2,
        column: 1,
        end_line: None,
        end_column: None,
    };
    let output = ProviderOutput {
        provider: "typescript".into(),
        entities: vec![module("src/a.ts")],
        collected: ["module", "imports"]
            .into_iter()
            .map(str::to_string)
            .collect(),
        universe: vec!["src/a.ts".into()],
        limits: vec![
            EngineLimit {
                provider: "typescript".into(),
                kind: "unresolved-import".into(),
                detail: "missing import target".into(),
                location: Some(at.clone()),
                relation: Some("imports".into()),
                target_file: Some("src/missing.ts".into()),
                type_only: Some(false),
                path_kind: None,
                ..EngineLimit::default()
            },
            EngineLimit {
                provider: String::new(),
                kind: "uncaptured".into(),
                detail: "target was not captured".into(),
                location: Some(at),
                relation: Some("imports".into()),
                target_file: Some("src/uncaptured.ts".into()),
                type_only: Some(false),
                path_kind: None,
                ..EngineLimit::default()
            },
        ],
        source_globs: vec!["**/*.ts".into()],
        ..ProviderOutput::default()
    };
    let result = Engine::new(vec![output], SnapshotFacts::default())
        .query_all(&query(json!({})))
        .expect("query with missing import targets");
    assert!(result.items.is_empty());
    assert!(
        result
            .limits
            .iter()
            .any(|limit| limit.kind == "unresolved-import")
    );
    assert!(result.limits.iter().any(|limit| {
        limit.kind == "uncaptured" && limit.target_file.as_deref() == Some("src/uncaptured.ts")
    }));
}

#[test]
fn malformed_or_incomplete_label_maps_are_rejected() {
    let source = engine(&["src/a.ts"], Vec::new(), true);
    for options in [
        json!({"groups": []}),
        json!({"owners": {"src/a.ts": "  "}}),
        json!({"groups": {"../src/a.ts": "group"}}),
        json!({"unknown": true}),
    ] {
        assert!(source.query_all(&query(options)).is_err());
    }
    assert!(source.query_all(&query(json!({"owners": {}}))).is_err());
}
