//! Expected values are arch-engine 0.2.5's own provider output for the same captured files.

use std::collections::BTreeMap;

use archlens_types::{EngineSnapshot, UncapturedEntry};
use serde_json::{Map, Value, json};

use super::TreeSitterProvider;
use archlens_types::graph::{Provider, ProviderOutput};
use archlens_types::languages::language_by_id;

fn texts(value: &Value) -> BTreeMap<String, String> {
    serde_json::from_value(value.clone()).expect("string map")
}

fn snapshot(input: &Value) -> EngineSnapshot {
    let field = |entry: &Value, name: &str| entry[name].as_str().expect(name).to_string();
    EngineSnapshot {
        label: String::new(),
        revision: None,
        files: texts(&input["files"]),
        links: texts(&input["links"]),
        directories: Vec::new(),
        uncaptured: input["uncaptured"]
            .as_array()
            .expect("uncaptured")
            .iter()
            .map(|entry| UncapturedEntry {
                path: field(entry, "path"),
                kind: field(entry, "kind"),
                reason: field(entry, "reason"),
            })
            .collect(),
        inventory: Vec::new(),
        fingerprint: String::new(),
    }
}

fn recorded(output: ProviderOutput) -> Value {
    let families: Map<String, Value> = output
        .limit_families
        .iter()
        .map(|(index, families)| (index.to_string(), json!(families)))
        .collect();
    let scopes: Map<String, Value> = output
        .limit_scopes
        .iter()
        .map(|(index, scope)| {
            let mut value = Map::new();
            value.insert("families".into(), json!(scope.families));
            if let Some(subjects) = &scope.subjects {
                value.insert("subjects".into(), json!(subjects));
            }
            (index.to_string(), Value::Object(value))
        })
        .collect();
    json!({
        "provider": output.provider,
        "entities": output.entities,
        "relations": output.relations,
        "limits": output.limits,
        "limitFamilies": families,
        "limitScopes": scopes,
        "collected": output.collected,
        "universe": output.universe,
    })
}

/// Compares row by row so a failure names the first difference.
fn assert_matches(case: &str) {
    let case: Value = serde_json::from_str(case).expect("recorded case");
    let language = case["language"]
        .as_str()
        .and_then(language_by_id)
        .and_then(|entry| entry.tree_sitter)
        .expect("registered tree-sitter language");
    let output = TreeSitterProvider::new(language)
        .collect(&snapshot(&case["input"]))
        .expect("collection");
    let actual = recorded(output);
    let expected = &case["output"];
    for part in ["universe", "entities", "relations", "limits"] {
        let rows = |value: &Value| value[part].as_array().cloned().unwrap_or_default();
        let (actual, expected) = (rows(&actual), rows(expected));
        for (index, (a, e)) in actual.iter().zip(&expected).enumerate() {
            assert_eq!(a, e, "{part}[{index}]");
        }
        assert_eq!(actual.len(), expected.len(), "{part} count");
    }
    assert_eq!(&actual, expected);
}

#[test]
fn python_entities_imports_and_calls_match_arch_engine() {
    assert_matches(include_str!("testdata/python.json"));
}

#[test]
fn go_packages_and_receiver_methods_match_arch_engine() {
    assert_matches(include_str!("testdata/go.json"));
}

#[test]
fn ruby_containers_and_sites_match_arch_engine() {
    assert_matches(include_str!("testdata/ruby.json"));
}
