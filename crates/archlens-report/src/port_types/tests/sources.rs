use std::rc::Rc;

use archlens_core::model::ReviewViewsData;
use archlens_engine::graph::Engine;
use archlens_types::graph::{
    Located, ProviderOutput, SnapshotFacts, WgslIrStruct, WgslIrStructField, WgslSpan,
};
use archlens_types::ts_types::EngineEntity;
use indexmap::IndexMap;

use crate::engine_access::SideEngines;
use crate::facts::report_facts;
use archlens_report_model::doc::{Raw, parse_report_file};
use archlens_report_model::records::{FlowSide, ReportTypeModel, ResolvedAnchor};

use super::super::resolve::{ResolvePortDefsInput, resolve_referenced_port_definitions};
use super::super::rust::find_rust_type_def;
use super::super::sources::WgslStructFile;

#[test]
fn rust_definitions_are_found_outside_comments_and_strings() {
    let long: Vec<String> = (0..45).map(|i| format!("    f{i}: u8,")).collect();
    let source = [
        "// struct Item { no: u8 }",
        "const S: &str = r\"struct Item {}\";",
        "pub(crate) struct Item<T> where T: Copy {",
        "    a: T, // }",
        "    b: &'static str,",
        "}",
        "pub struct Pair(pub u32, Vec<(u8, u8)>);",
        "pub struct Unit;",
        "type Alias = Result<[u8; 4], Error>;",
        "enum Kind { A { x: u8 }, B }",
        &format!("struct Long {{\n{}\n}}", long.join("\r\n")),
    ]
    .join("\n");
    let find = |name| find_rust_type_def(&source, name).map(|found| (found.line, found.definition));
    let item = "pub(crate) struct Item<T> where T: Copy {\n    a: T, // }\n    b: &'static str,\n}";
    assert_eq!(find("Item"), Some((3, item.to_string())));
    assert_eq!(
        find("Pair"),
        Some((7, "pub struct Pair(pub u32, Vec<(u8, u8)>);".to_string()))
    );
    assert_eq!(find("Unit"), Some((8, "pub struct Unit;".to_string())));
    assert_eq!(
        find("Alias"),
        Some((9, "type Alias = Result<[u8; 4], Error>;".to_string()))
    );
    assert_eq!(
        find("Kind"),
        Some((10, "enum Kind { A { x: u8 }, B }".to_string()))
    );
    let cut = format!("struct Long {{\n{}\n// ...", long[..39].join("\n"));
    assert_eq!(find("Long"), Some((11, cut)));
    assert_eq!(find("Missing"), None);
}

fn definition_data() -> ReviewViewsData {
    let sources = serde_json::json!({
        "a/src/x.ts": "export interface Cfg {\n  n: number;\n}\n",
        "b/src/y.ts": "interface Cfg { b: 1 }\n",
        "a/src/lib.rs": "pub struct Local { a: u8 }\n",
        "b/src/pref.rs": "mod pref;\n",
        "b/src/near.rs": "pub struct Local { b: u8 }\n",
        "a/src/only.rs": "pub struct Far;\n",
    });
    let node = |name: &str, file: &str, kind: &str, signature: &str| {
        let after = serde_json::json!({
            "id": name, "file": file, "name": name, "qualifiedName": name, "kind": kind,
            "location": {
                "file": file, "line": 1, "endLine": 1, "column": 1, "endColumn": 1
            },
            "fingerprint": "", "signature": signature, "exported": true,
            "test": false, "generated": false
        });
        let mut delta = after.clone();
        delta["after"] = after;
        delta["status"] = "added".into();
        delta["impact"] = false.into();
        delta
    };
    let side = serde_json::json!({
        "label": "h", "revision": "h", "diagnostics": [], "scope": "s", "inventory": [],
        "metrics": { "files": 0, "nodes": 0, "edges": 0, "calls": 0, "resolvedCalls": 0 }
    });
    serde_json::from_value(serde_json::json!({
        "schemaVersion": 1, "title": "t", "note": "", "inventoryComplete": true,
        "artifacts": [],
        "review": {
            "schemaVersion": 1, "toolVersion": "v", "title": "t", "fingerprint": "f",
            "base": side, "head": side, "edges": [], "files": [], "findings": [],
            "nodes": [
                node("Node", "missing.ts", "type", "type Node = 1"),
                node("Fn", "a/src/x.ts", "function", "fn"),
            ],
            "unknowns": { "base": [], "head": [] },
            "sources": { "base": {}, "head": sources },
            "summary": {
                "changedFiles": 0, "formattingOnly": 0, "changedSymbols": 0,
                "addedEdges": 0, "removedEdges": 0, "impactedUnchanged": 0
            },
            "limitations": []
        }
    }))
    .expect("a bundle")
}

fn definition_engines() -> SideEngines {
    let entity = |name: &str, file: &str, end: u32, exported: bool, attrs| {
        serde_json::from_value::<EngineEntity>(serde_json::json!({
            "id": format!("{file}#{name}"), "kind": "declaration", "subkind": "interface",
            "provider": "typescript", "name": name, "exported": exported,
            "location": { "file": file, "line": 1, "endLine": end, "column": 1 },
            "certainty": "certain", "attrs": attrs
        }))
        .expect("an entity")
    };
    let output = ProviderOutput {
        provider: "typescript".into(),
        entities: vec![
            entity("Cfg", "b/src/y.ts", 1, true, serde_json::json!({})),
            entity("Cfg", "a/src/x.ts", 3, false, serde_json::json!({})),
            entity(
                "Sig",
                "missing.ts",
                1,
                true,
                serde_json::json!({ "signature": "interface Sig {}" }),
            ),
        ],
        ..ProviderOutput::default()
    };
    SideEngines {
        base: None,
        head: Some(Rc::new(Engine::new(vec![output], SnapshotFacts::default()))),
    }
}

fn definition_wgsl() -> IndexMap<String, WgslStructFile> {
    let field = |name: &str, wgsl_type: &str| WgslIrStructField {
        name: name.into(),
        wgsl_type: wgsl_type.into(),
    };
    let file = |path: &str, structs: Vec<(&str, Vec<WgslIrStructField>)>| {
        let structs = structs
            .into_iter()
            .map(|(name, fields)| Located {
                fact: WgslIrStruct {
                    name: name.into(),
                    span: WgslSpan::default(),
                    fields,
                },
                start: None,
                end: None,
            })
            .collect();
        (
            path.to_string(),
            WgslStructFile {
                file_path: path.into(),
                structs,
            },
        )
    };
    IndexMap::from([
        file(
            "s/a.wgsl",
            vec![
                ("Cam", vec![field("p", "vec4<f32>"), field("n", "u32")]),
                ("Cfg", vec![]),
                ("Arc", vec![]),
            ],
        ),
        file("s/b.wgsl", vec![("Cam", vec![])]),
    ])
}

fn definition_models() -> (ReportTypeModel, [ReportTypeModel; 2]) {
    let model: ReportTypeModel = serde_json::from_value(serde_json::json!({
        "id": "camId", "label": "Cam", "kind": "wgsl", "proof": "authored",
        "proofDetail": "", "definition": "d", "authoredDefinition": "a", "panelId": "tp"
    }))
    .expect("a type");
    let mut linked = model.clone();
    linked.id = "Cfg".into();
    linked.label = Raw::Str("other".into());
    linked.panel_id = "cp".into();
    (model.clone(), [model, linked])
}

fn definition_anchors(anchors: &[&str]) -> Vec<ResolvedAnchor> {
    anchors
        .iter()
        .map(|&file| ResolvedAnchor {
            side: FlowSide::Head,
            file: file.into(),
            line: 1,
            end_line: 1,
            symbol: None,
            quote: None,
        })
        .collect()
}

/// Looks up the types a port names, against one captured bundle and one TypeScript engine.
fn definitions(
    authored: &str,
    spec: &str,
    anchors: &[&str],
    referenced: bool,
) -> Vec<serde_json::Value> {
    let data = definition_data();
    let engines = definition_engines();
    let wgsl = definition_wgsl();
    let (model, models) = definition_models();
    let anchors = definition_anchors(anchors);
    let spec = parse_report_file(spec).expect("parses").root;
    let facts = report_facts(&data);
    resolve_referenced_port_definitions(ResolvePortDefsInput {
        spec: &spec,
        authored_type: Some(authored),
        derived_type: None,
        referenced_type: referenced.then_some(&model),
        side: FlowSide::Head,
        box_anchors: &[],
        port_anchors: &anchors,
        wgsl_files: Some(&wgsl),
        facts: &facts,
        engines: &engines,
        type_models: if referenced { &models } else { &[] },
    })
    .iter()
    .map(|def| serde_json::to_value(def).expect("serializes"))
    .collect()
}

fn found(name: &str, kind: &str, definition: &str, source: &str) -> serde_json::Value {
    serde_json::json!({
        "name": name, "kind": kind, "definition": definition, "source": source
    })
}

#[test]
fn wgsl_structs_come_from_anchored_files_first_and_follow_slot_hints() {
    let cam = "struct Cam { p: vec4<f32>; n: u32 }";
    let plain = "{ name: p }";
    assert_eq!(
        definitions("Cam", plain, &["s/b.wgsl"], false),
        [found("Cam", "wgsl", "struct Cam {}", "s/b.wgsl")]
    );
    assert_eq!(
        definitions("Cam", plain, &[], false),
        [found("Cam", "wgsl", cam, "s/a.wgsl")]
    );
    assert_eq!(
        definitions("Cfg", "{ name: p, slot: '@binding(0)' }", &[], false),
        [found("Cfg", "wgsl", "struct Cfg {}", "s/a.wgsl")]
    );
    // A built-in name is not looked up, even where a file declares it.
    assert!(definitions("Arc", plain, &[], false).is_empty());
}

#[test]
fn typescript_declarations_prefer_anchored_files_then_fall_back() {
    let plain = "{ name: p }";
    // Without a hint TypeScript is searched before WGSL, exported declarations first.
    assert_eq!(
        definitions("Cfg", plain, &[], false),
        [found("Cfg", "ts", "interface Cfg { b: 1 }", "b/src/y.ts:1")]
    );
    assert_eq!(
        definitions("Cfg", plain, &["a/src/x.ts"], false),
        [found(
            "Cfg",
            "ts",
            "export interface Cfg {\n  n: number;\n}",
            "a/src/x.ts:1"
        )]
    );
    // A signature when the lines are not captured; a bundle node when the engine has nothing.
    assert_eq!(
        definitions("Sig | Node | Fn | Array | X | Gone", plain, &[], false),
        [
            found("Sig", "ts", "interface Sig {}", "missing.ts:1"),
            found("Node", "ts", "type Node = 1", "missing.ts:1"),
        ]
    );
}

#[test]
fn rust_types_are_searched_from_the_anchored_crate_outwards() {
    let plain = "{ name: p }";
    for (name, anchor, definition, source) in [
        (
            "Local",
            "b/src/pref.rs",
            "pub struct Local { b: u8 }",
            "b/src/near.rs:1",
        ),
        (
            "Local",
            "a/src/lib.rs",
            "pub struct Local { a: u8 }",
            "a/src/lib.rs:1",
        ),
        ("Far", "b/src/pref.rs", "pub struct Far;", "a/src/only.rs:1"),
    ] {
        assert_eq!(
            definitions(name, plain, &[anchor], false),
            [found(name, "rust", definition, source)],
            "{name} from {anchor}"
        );
    }
}

#[test]
fn the_referenced_type_leads_and_links_reach_their_panels() {
    let referenced = serde_json::json!({
        "name": "Cam", "kind": "wgsl", "definition": "d",
        "authoredDefinition": "a", "panelId": "tp"
    });
    let mut linked = found("Cfg", "wgsl", "struct Cfg {}", "s/a.wgsl");
    linked["panelId"] = "cp".into();
    assert_eq!(
        definitions("Cam Cfg", "{ name: p }", &[], true),
        [referenced.clone(), linked]
    );
    assert_eq!(definitions("", "{ name: p }", &[], true), [referenced]);
}
