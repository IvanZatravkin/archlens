//! `testdata.json` holds one provider output and what arch-engine 0.2.5 answered over it.

use std::collections::BTreeMap;

use archlens_types::UncapturedEntry;
use serde_json::{Value, json};

use archlens_engine::graph::Engine;
use archlens_engine::graph::limits::snapshot_facts;
use archlens_engine::graph::unavailable::{UnavailableProvider, collect_output};
use archlens_types::EngineSnapshot;
use archlens_types::graph::{LimitScope, ProviderOutput};

use super::{EngineQuery, FileSelection};
use crate::attach::TEST_FAMILIES;

fn text(value: &Value) -> String {
    value.as_str().expect("string").to_string()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().expect("list")
}

/// Recorded locations omit an absent line or column.
fn parsed<T: serde::de::DeserializeOwned>(value: &Value) -> T {
    let mut value = value.clone();
    if let Some(location) = value.get_mut("location").and_then(Value::as_object_mut) {
        for key in ["line", "column"] {
            location.entry(key).or_insert(0.into());
        }
    }
    serde_json::from_value(value).expect("recorded row")
}

fn snapshot(case: &Value) -> EngineSnapshot {
    let files: BTreeMap<String, String> =
        serde_json::from_value(case["files"].clone()).expect("files");
    EngineSnapshot {
        label: "head".into(),
        revision: None,
        files,
        links: BTreeMap::new(),
        directories: Vec::new(),
        uncaptured: list(&case["uncaptured"])
            .iter()
            .map(|entry| UncapturedEntry {
                path: text(&entry["path"]),
                kind: text(&entry["kind"]),
                reason: text(&entry["reason"]),
            })
            .collect(),
        inventory: Vec::new(),
        fingerprint: String::new(),
    }
}

fn provider_output(row: &Value) -> ProviderOutput {
    let strings = |key: &str| list(&row[key]).iter().map(text).collect::<Vec<_>>();
    ProviderOutput {
        provider: text(&row["provider"]),
        entities: list(&row["entities"]).iter().map(parsed).collect(),
        relations: list(&row["relations"]).iter().map(parsed).collect(),
        limits: list(&row["limits"]).iter().map(parsed).collect(),
        limit_families: serde_json::from_value(row["limitFamilies"].clone()).expect("families"),
        limit_scopes: row["limitScopes"]
            .as_object()
            .expect("scopes")
            .iter()
            .map(|(index, scope)| {
                let names = |key: &str| {
                    let found = scope.get(key)?;
                    Some(list(found).iter().map(text).collect::<Vec<_>>())
                };
                let scope = LimitScope {
                    families: names("families").expect("families"),
                    subjects: names("subjects"),
                    paths: names("paths"),
                };
                (index.parse().expect("limit index"), scope)
            })
            .collect(),
        collected: strings("collected").into_iter().collect(),
        universe: strings("universe"),
        source_globs: vec!["**/*.ts".into()],
        excluded_directories: vec!["dist".into(), "target".into()],
        ..ProviderOutput::default()
    }
}

fn recorded() -> (Value, Engine) {
    recorded_with(Vec::new())
}

fn recorded_with(extra: Vec<ProviderOutput>) -> (Value, Engine) {
    let case: Value = serde_json::from_str(include_str!("testdata.json")).expect("recorded case");
    let snapshot = snapshot(&case);
    let mut outputs: Vec<ProviderOutput> =
        list(&case["outputs"]).iter().map(provider_output).collect();
    let mut missing = UnavailableProvider::new(
        text(&case["unavailable"]["name"]),
        text(&case["unavailable"]["reason"]),
    );
    outputs.push(collect_output(&mut missing, &snapshot));
    outputs.extend(extra);
    let facts = snapshot_facts(&snapshot, &outputs);
    (
        case,
        Engine::new(outputs, facts).with_families(TEST_FAMILIES),
    )
}

fn rows<'a, T: serde::Serialize + 'a>(items: impl IntoIterator<Item = &'a T>) -> Vec<Value> {
    items
        .into_iter()
        .map(|item| serde_json::to_value(item).expect("row"))
        .collect()
}

#[test]
fn snapshot_gaps_become_the_limits_arch_engine_records() {
    let (case, engine) = recorded();
    assert_eq!(rows(engine.read_limits(None)), list(&case["storeLimits"]));
}

#[test]
fn a_single_result_query_answers_and_refuses_as_arch_engine_does() {
    let (case, engine) = recorded();
    let cases = list(&case["cases"]);
    assert_eq!(cases.len(), 60);
    for expected in cases {
        let query = &expected["query"];
        match engine.query_one(query) {
            Ok(entity) => assert_eq!(Value::String(entity.id), expected["one"], "{query}"),
            Err(error) => assert_eq!(Value::String(error.message), expected["error"], "{query}"),
        }
    }
}

#[test]
fn file_queries_carry_the_same_items_and_limits() {
    let (case, engine) = recorded();
    for expected in list(&case["all"]) {
        let file = text(&expected["file"]);
        let select = match expected["select"].as_str() {
            Some("declarations") => FileSelection::Declarations,
            Some("members") => FileSelection::Members,
            _ => FileSelection::Modules,
        };
        let label = format!("{file} {select:?}");
        let result = engine.query_files(&file, select).expect("query");
        let items: Vec<Value> = result
            .items
            .into_iter()
            .map(|entity| Value::String(entity.id))
            .collect();
        assert_eq!(items, list(&expected["items"]), "{label}");
        assert_eq!(rows(&result.limits), list(&expected["limits"]), "{label}");
    }
}

/// The row matches, so only the unresolved import stands between the query and one answer.
#[test]
fn attaching_a_value_does_not_certify_an_unresolved_import() {
    let row = parsed(&json!({
        "id": "git-history:file:src/a.ts", "kind": "extension", "subkind": "git-history-by-file",
        "provider": "git-history", "location": {"file": "src/a.ts"}, "certainty": "syntax",
        "attrs": {"joinKey": "src/a.ts", "churn": 1},
    }));
    let (_, engine) = recorded_with(vec![ProviderOutput {
        provider: "git-history".into(),
        entities: vec![row],
        collected: ["git-history-by-file".to_string()].into(),
        ..ProviderOutput::default()
    }]);
    let query = json!([
        ["files", "src/a.ts"],
        ["sites", {"kind": "import"}],
        ["attach", {"kind": "git-history-by-file", "as": "history"}],
        ["targets"]
    ]);
    let error = engine.query_one(&query).expect_err("refused").message;
    assert!(
        error.starts_with("Cannot certify a single result: unresolved import './gone'."),
        "{error}"
    );
}

/// `d:local` has no `complexity`: the recorded message stays, and its id is data as well.
#[test]
fn an_unrankable_item_is_listed_by_id() {
    let (_, engine) = recorded();
    let query = json!([
        ["files", "src/a.ts"],
        ["declarations"],
        ["orderBy", {"attr": "complexity", "direction": "desc"}]
    ]);
    let result = engine.query_all(&query).expect("query");
    let gaps: Vec<_> = result
        .unmeasured
        .iter()
        .map(|gap| (gap.provider.as_str(), gap.name.as_str(), gap.ids.clone()))
        .collect();
    assert_eq!(
        gaps,
        [("typescript", "complexity", vec!["d:local".to_string()])]
    );
}

#[test]
fn discovery_keeps_known_references_but_execution_requires_the_whole_recipe() {
    use super::{referenced_families, requested_families};

    let mut recipe = json!([
        ["extensions", {"kind":"cpu-profile-by-function"}],
        ["declarations", {"kind":"changed-function"}],
        ["attach", {"kind":"git-history-by-file"}]
    ]);
    let kinds = |families: Vec<archlens_types::graph::attach::Family>| {
        families
            .into_iter()
            .map(|family| family.kind)
            .collect::<Vec<_>>()
    };
    let expected = ["cpu-profile-by-function", "git-history-by-file"];
    assert_eq!(
        kinds(referenced_families(&TEST_FAMILIES, &recipe)),
        expected
    );
    let error = requested_families(&TEST_FAMILIES, &recipe).expect_err("missing alias");
    assert_eq!(error.code, "invalid-step");
    assert_eq!(
        error.message,
        r#"Step 3 (attach): bad argument {"kind":"git-history-by-file"}."#
    );

    recipe[2][1]["as"] = json!("history");
    assert_eq!(
        kinds(requested_families(&TEST_FAMILIES, &recipe).expect("validated")),
        expected
    );
}

mod cycles;
mod extensions;
mod gaps;

#[test]
fn extension_queries_preserve_scoped_gaps_roles_and_repository_endpoints() {
    extensions::assert_extension_queries();
}
#[test]
fn provider_typescript_preserves_declaration_files_into_imports() {
    use archlens_types::graph::SnapshotFacts;

    let ts = ProviderOutput {
        provider: "typescript".into(),
        universe: vec!["src/types.d.ts".into(), "src/a.ts".into()],
        collected: ["module", "imports"]
            .into_iter()
            .map(str::to_string)
            .collect(),
        entities: vec![parsed(&json!({
            "id": "m:a",
            "kind": "module",
            "provider": "typescript",
            "location": {"file": "src/a.ts"},
            "certainty": "syntax",
        }))],
        limits: vec![parsed(&json!({
            "provider": "typescript",
            "kind": "not-collected",
            "detail": "dts import gap",
            "relation": "imports",
            "location": {"file": "src/types.d.ts", "line": 1, "column": 1},
        }))],
        limit_families: BTreeMap::from([(0, vec!["imports".to_string()])]),
        ..ProviderOutput::default()
    };
    let engine = Engine::new(vec![ts], SnapshotFacts::default()).with_families(TEST_FAMILIES);
    let result = engine
        .query_all(&json!([
            ["files", "src/*"],
            ["provider", "typescript"],
            ["imports"]
        ]))
        .expect("query");
    assert!(result.items.is_empty(), "{:?}", result.items);
    assert!(
        result.limits.iter().any(|limit| {
            limit.detail == "dts import gap"
                && limit.location.as_ref().map(|at| at.file.as_str()) == Some("src/types.d.ts")
        }),
        "{:?}",
        result.limits
    );
}
