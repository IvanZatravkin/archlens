use std::collections::BTreeMap;

use archlens_engine::to_engine_snapshot;
use archlens_types::snapshot::Snapshot;
use serde_json::{Value, json};

use super::*;
use crate::engine_symbol::{SymbolPresence, resolve_engine_symbol};

fn snapshot(files: BTreeMap<String, String>) -> EngineSnapshot {
    let snapshot = Snapshot {
        label: "head".to_string(),
        files,
        ..Snapshot::default()
    };
    to_engine_snapshot(&snapshot, &Config::default())
}

fn graph(snapshot: &EngineSnapshot) -> Rc<Engine> {
    with_report_compiler(snapshot, FlowSide::Head, None, None, |compiler| {
        plain_engine(snapshot, code_outputs(None, &compiler, None)).map(Rc::new)
    })
    .expect("TypeScript files open a provider")
}

// `testdata/ts_graph.json` is what arch-engine 0.2.5 answers for `ts_graph_files.json`.
#[test]
fn engine_graph_of_typescript_matches_arch_engine() {
    let files = serde_json::from_str(include_str!("../testdata/ts_graph_files.json")).unwrap();
    let engine = graph(&snapshot(files));
    let expected: Value = serde_json::from_str(include_str!("../testdata/ts_graph.json")).unwrap();
    let entities: Vec<_> = ["module", "declaration", "member", "site", "package"]
        .into_iter()
        .flat_map(|kind| engine.entities(kind))
        .collect();
    let module_line_counts: Vec<_> = entities
        .iter()
        .filter(|entity| entity.kind == "module")
        .map(|entity| {
            (
                entity.location.file.clone(),
                entity
                    .attrs
                    .as_ref()
                    .and_then(|attrs| attrs.get("lineCount"))
                    .and_then(Value::as_u64),
            )
        })
        .collect();
    // Hand-counted from ts_graph_files.json; its source strings each end in a newline.
    assert_eq!(
        module_line_counts,
        vec![
            ("src/base.ts".to_string(), Some(3)),
            ("src/main.test.ts".to_string(), Some(2)),
            ("src/main.ts".to_string(), Some(16)),
            ("src/view.tsx".to_string(), Some(9)),
        ]
    );

    // Keep the external arch-engine 0.2.5 oracle exact except for this newly measured attribute.
    let mut oracle_entities = json!(entities);
    for entity in oracle_entities.as_array_mut().unwrap() {
        if entity.get("kind").and_then(Value::as_str) != Some("module") {
            continue;
        }
        let object = entity.as_object_mut().unwrap();
        let remove_attrs = object
            .get_mut("attrs")
            .and_then(Value::as_object_mut)
            .is_some_and(|attrs| {
                attrs.remove("lineCount");
                attrs.is_empty()
            });
        if remove_attrs {
            object.remove("attrs");
        }
    }
    let relations: Vec<_> = engine
        .relations(&[
            "contains",
            "calls",
            "constructs",
            "jsx",
            "references",
            "type-references",
            "imports",
            "re-exports",
            "heritage",
        ])
        .collect();
    let limits: Vec<_> = engine.read_limits(None).collect();
    for (name, actual) in [
        ("entities", oracle_entities),
        ("relations", json!(relations)),
        ("limits", json!(limits)),
    ] {
        let actual = actual.as_array().unwrap();
        let expected = expected[name].as_array().unwrap();
        let missing: Vec<_> = expected.iter().filter(|e| !actual.contains(e)).collect();
        let extra: Vec<_> = actual.iter().filter(|a| !expected.contains(a)).collect();
        assert!(
            missing.is_empty() && extra.is_empty(),
            "{name}: missing {missing:#?}\nextra {extra:#?}"
        );
        assert_eq!(actual, expected, "{name} are in another order");
    }
}

#[test]
fn engine_symbol_is_unknown_rather_than_absent_without_the_captured_config() {
    let source = "export function run() {}\nexport class A { run() {} }\n";
    let mut files = BTreeMap::from([("src/a.ts".to_string(), source.to_string())]);
    let without = graph(&snapshot(files.clone()));
    assert_eq!(
        resolve_engine_symbol(Some(&without), "src/a.ts#missing"),
        SymbolPresence::Unknown {
            reason: "typescript collects no module facts (step 1, files(\"src/a.ts\")), so an empty answer would not mean none exist; TypeScript files exist but tsconfig.json was not captured; typescript collects no declaration facts (step 2, declarations()), so an empty answer would not mean none exist; typescript collects no member facts (step 2, members()), so an empty answer would not mean none exist"
                .to_string()
        }
    );
    files.insert("tsconfig.json".to_string(), "{}".to_string());
    let with = graph(&snapshot(files));
    assert!(matches!(
        resolve_engine_symbol(Some(&with), "src/a.ts#A.run"),
        SymbolPresence::Found { entity } if entity.location.line == 2
    ));
    assert_eq!(
        resolve_engine_symbol(Some(&with), "src/a.ts#missing"),
        SymbolPresence::Absent
    );
}

#[test]
fn engine_anchor_sides_follow_at_picture_and_single_revision() {
    let sides = |text: &str| {
        report_query_anchor_sides(&archlens_report_model::doc::parse_report_file(text).unwrap())
    };
    let anchor = "lanes:\n  - anchor: { query: [] }\n";
    assert_eq!(sides(anchor), QuerySides::default());
    assert_eq!(
        sides(&format!("revision: abc\n{anchor}")),
        QuerySides {
            base: false,
            head: true
        }
    );
    assert_eq!(
        sides("pictures:\n  - side: base\n    arrows:\n      - anchors: [{ query: [] }]\n"),
        QuerySides {
            base: true,
            head: false
        }
    );
}
