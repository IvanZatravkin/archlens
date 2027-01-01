//! The expected output is arch-engine 0.2.5's `rust` provider on the same files.

use super::*;

fn snapshot(files: BTreeMap<String, String>) -> EngineSnapshot {
    EngineSnapshot {
        label: "x".into(),
        revision: None,
        links: Default::default(),
        directories: vec![],
        inventory: vec![],
        fingerprint: String::new(),
        uncaptured: vec![],
        files,
    }
}

fn run(files: BTreeMap<String, String>) -> Value {
    let out = RustProvider::new().collect(&snapshot(files)).unwrap();
    let limits: Vec<Value> = out
        .limits
        .iter()
        .enumerate()
        .map(|(at, limit)| {
            let mut value = serde_json::to_value(limit).unwrap();
            value["families"] = json!(out.limit_families.get(&at));
            value["scope"] = out.limit_scopes.get(&at).map_or(
                Value::Null,
                |scope| json!({ "families": scope.families, "paths": scope.paths }),
            );
            value
        })
        .collect();
    without_nulls(json!({
        "entities": out.entities, "relations": out.relations, "limits": limits,
        "collected": out.collected, "universe": out.universe,
    }))
}

fn without_nulls(value: Value) -> Value {
    match value {
        Value::Array(items) => items.into_iter().map(without_nulls).collect(),
        Value::Object(map) => Value::Object(
            map.into_iter()
                .filter(|(_, value)| !value.is_null())
                .map(|(key, value)| (key, without_nulls(value)))
                .collect(),
        ),
        other => other,
    }
}

#[test]
fn facts_calls_and_limits_match_arch_engine_in_order() {
    let mut expected: Value = serde_json::from_str(include_str!("testdata/provider.json")).unwrap();
    let files = serde_json::from_value(expected["files"].take()).unwrap();
    let expected = without_nulls(expected);
    let got = run(files);
    for key in ["universe", "collected", "entities", "relations", "limits"] {
        let (got, expected) = (
            got[key].as_array().unwrap(),
            expected[key].as_array().unwrap(),
        );
        for (at, (got, expected)) in got.iter().zip(expected).enumerate() {
            assert_eq!(got, expected, "{key}[{at}]");
        }
        assert_eq!(got.len(), expected.len(), "{key}");
    }
}

#[test]
fn work_on_several_threads_answers_in_the_order_of_the_items() {
    let items: Vec<usize> = (0..1000).collect();
    let doubled = super::in_parallel(&items, || (), |_, item| item * 2);
    let expected: Vec<usize> = (0..1000).map(|item| item * 2).collect();
    assert_eq!(doubled.ok(), Some(expected));
}

/// Walking a tree recurses, so every thread that walks one needs the deep stack.
#[test]
fn a_file_nested_just_under_the_limit_is_read_on_any_thread() {
    let nested = |levels: usize| {
        let (open, close) = ("(\n".repeat(levels), ")".repeat(levels));
        format!("pub fn f() {{ let x = {open}1{close}; }}\n")
    };
    let files = |levels| -> BTreeMap<String, String> {
        (0..16)
            .map(|n| (format!("src/m{n:02}.rs"), nested(levels)))
            .collect()
    };
    let deep = run(files(super::MAX_DEPTH - 20));
    assert_eq!(deep["universe"].as_array().map(Vec::len), Some(16));
    assert!(!deep["entities"].as_array().unwrap().is_empty());

    let mut snapshot_files = files(10);
    snapshot_files.insert("src/m07.rs".to_string(), nested(super::MAX_DEPTH + 1));
    let failed = RustProvider::new().collect(&snapshot(snapshot_files));
    assert_eq!(
        failed.err().map(|error| error.to_string()).as_deref(),
        Some("Maximum call stack size exceeded")
    );
}

#[test]
fn module_attrs_keep_their_key_order() {
    let files: BTreeMap<String, String> = [
        ("Cargo.toml", "[package]\nname = \"demo\"\n"),
        ("src/lib.rs", "pub fn f() {}\n"),
    ]
    .into_iter()
    .map(|(path, text)| (path.to_string(), text.to_string()))
    .collect();
    let got = run(files);
    let module = got["entities"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entity| entity["kind"] == "module" && entity["qualifiedName"] == "src/lib.rs")
        .expect("module entity for src/lib.rs");
    let keys: Vec<&str> = module["attrs"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        keys,
        [
            "declaresModules",
            "passThrough",
            "impureBarrelLine",
            "allReachableViaCfgTest",
            "isCrateRoot",
            "crateRootKind",
            "modulePath",
            "hasDoc",
            "lineCount",
            "prodLineCount",
            "prodCodeLineCount",
            "hasUseAfterItem",
            "crate",
            "crateId",
        ]
    );
}

#[test]
fn shared_file_conflicting_authored_paths_use_js_cmp_order() {
    let files: BTreeMap<String, String> = [
        ("Cargo.toml", "[workspace]\nmembers = [\"a\", \"b\"]\n"),
        ("a/Cargo.toml", "[package]\nname = \"a\"\n"),
        ("b/Cargo.toml", "[package]\nname = \"b\"\n"),
        ("a/src/lib.rs", "#[path = \"../../shared.rs\"]\nmod a;\n"),
        ("b/src/lib.rs", "#[path = \"../../shared.rs\"]\nmod B;\n"),
        ("shared.rs", "pub fn s() {}\n"),
    ]
    .into_iter()
    .map(|(path, text)| (path.to_string(), text.to_string()))
    .collect();
    let got = run(files);
    let modules: Vec<&Value> = got["entities"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|entity| entity["kind"] == "module" && entity["qualifiedName"] == "shared.rs")
        .collect();
    assert_eq!(modules.len(), 1);
    assert!(modules[0]["attrs"].get("modulePath").is_none());

    let limits: Vec<&Value> = got["limits"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|limit| limit["kind"] == "not-collected")
        .collect();
    assert_eq!(limits.len(), 1);
    assert_eq!(
        limits[0]["detail"],
        "Rust module shared.rs has conflicting authored paths: crate::B, crate::a."
    );
    assert_eq!(
        limits[0]["scope"],
        json!({ "families": ["rust:module-path"], "paths": ["shared.rs"] })
    );
}

#[test]
fn aliased_reexport_carries_alias_attr_with_leaf_span() {
    let files: BTreeMap<String, String> = [
        ("Cargo.toml", "[package]\nname = \"demo\"\n"),
        (
            "src/lib.rs",
            "mod inner;\npub use inner::Rate as PublicRate;\n",
        ),
        ("src/inner.rs", "pub struct Rate;\n"),
        ("src/c.rs", "use crate::PublicRate as Local;\n"),
    ]
    .into_iter()
    .map(|(path, text)| (path.to_string(), text.to_string()))
    .collect();
    let got = run(files);
    let relations = got["relations"].as_array().unwrap();
    let reexport = relations
        .iter()
        .find(|rel| rel["kind"] == "re-exports")
        .expect("re-exports relation");
    assert_eq!(reexport["attrs"]["targetName"], "Rate");
    assert_eq!(reexport["attrs"]["alias"], "PublicRate");
    let site_id = reexport["site"].as_str().unwrap();
    let site = got["entities"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entity| entity["id"] == site_id)
        .expect("re-export site");
    assert_eq!(site["location"]["column"], 16);
    assert_eq!(site["location"]["endColumn"], 20);
    assert!(site["attrs"].get("alias").is_none());
    assert!(
        relations
            .iter()
            .filter(|rel| rel["kind"] == "imports")
            .all(|rel| rel["attrs"].get("alias").is_none())
    );
}
