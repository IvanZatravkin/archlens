use archlens_query::EngineQuery;
use archlens_types::Snapshot;
use archlens_types::graph::ProviderOutput;
use serde_json::json;

use super::{EntOpts, RelOpts, at, ent, rel, run};

fn module(id: &str, file: &str) -> archlens_types::EngineEntity {
    ent(
        "rust",
        id,
        "module",
        "file",
        at(file, 1, 1, 1, 1),
        EntOpts {
            name: Some(file),
            ..EntOpts::default()
        },
    )
}

fn rust_gap_entities() -> Vec<archlens_types::EngineEntity> {
    vec![
        module("rs:m:types", "src/types.rs"),
        module("rs:m:parent", "src/parent.rs"),
        module("rs:m:child", "src/parent/child.rs"),
        module("rs:m:barrel", "src/barrel.rs"),
        module("rs:m:direct", "src/direct.rs"),
        module("rs:m:alias", "src/alias.rs"),
        module("rs:m:std_user", "src/std_user.rs"),
        ent(
            "rust",
            "rs:d:widget",
            "declaration",
            "class",
            at("src/types.rs", 1, 1, 1, 18),
            EntOpts {
                name: Some("Widget"),
                exported: Some(true),
                ..EntOpts::default()
            },
        ),
        ent(
            "rust",
            "rs:d:error",
            "declaration",
            "class",
            at("src/types.rs", 2, 1, 2, 17),
            EntOpts {
                name: Some("Error"),
                exported: Some(true),
                ..EntOpts::default()
            },
        ),
        ent(
            "rust",
            "rs:s:use_widget",
            "site",
            "use",
            at("src/parent.rs", 1, 1, 1, 25),
            EntOpts {
                text: Some("crate::types::Widget"),
                attrs: Some(json!({"resolution": "local"})),
                ..EntOpts::default()
            },
        ),
        ent(
            "rust",
            "rs:s:glob",
            "site",
            "use",
            at("src/parent/child.rs", 1, 1, 1, 13),
            EntOpts {
                text: Some("super::*"),
                attrs: Some(json!({"resolution": "local"})),
                ..EntOpts::default()
            },
        ),
        ent(
            "rust",
            "rs:s:tref",
            "site",
            "type-reference",
            at("src/direct.rs", 2, 16, 2, 29),
            EntOpts {
                // Matches RustProvider: non-generic scoped path omits `writtenType`.
                text: Some("types::Widget"),
                attrs: Some(json!({"isTypeParameter": false, "resolved": false})),
                ..EntOpts::default()
            },
        ),
        ent(
            "rust",
            "rs:s:alias_tref",
            "site",
            "type-reference",
            at("src/alias.rs", 2, 16, 2, 30),
            EntOpts {
                text: Some("barrel::Gadget"),
                attrs: Some(json!({"isTypeParameter": false, "resolved": false})),
                ..EntOpts::default()
            },
        ),
        ent(
            "rust",
            "rs:s:std_err",
            "site",
            "type-reference",
            at("src/std_user.rs", 2, 16, 2, 30),
            EntOpts {
                text: Some("std::io::Error"),
                attrs: Some(json!({"isTypeParameter": false, "resolved": false})),
                ..EntOpts::default()
            },
        ),
    ]
}

fn rust_gap_fixture() -> ProviderOutput {
    ProviderOutput {
        provider: "rust".into(),
        collected: [
            "module",
            "declaration",
            "imports",
            "relation:calls",
            "site:use",
            "site:type-reference",
        ]
        .map(str::to_string)
        .into(),
        entities: rust_gap_entities(),
        relations: vec![
            rel(
                "rust",
                "imports",
                "rs:m:parent",
                Some("rs:m:types"),
                true,
                at("src/parent.rs", 1, 1, 1, 25),
                RelOpts {
                    site: Some("rs:s:use_widget"),
                    attrs: Some(json!({"targetFile": "src/types.rs", "targetName": "Widget"})),
                    ..RelOpts::default()
                },
            ),
            rel(
                "rust",
                "re-exports",
                "rs:m:child",
                Some("rs:m:parent"),
                true,
                at("src/parent/child.rs", 1, 1, 1, 13),
                RelOpts {
                    site: Some("rs:s:glob"),
                    attrs: Some(json!({"targetFile": "src/parent.rs"})),
                    ..RelOpts::default()
                },
            ),
            rel(
                "rust",
                "re-exports",
                "rs:m:barrel",
                Some("rs:m:types"),
                true,
                at("src/barrel.rs", 1, 1, 1, 35),
                RelOpts {
                    attrs: Some(json!({
                        "targetFile": "src/types.rs",
                        "targetName": "Widget",
                        "alias": "Gadget"
                    })),
                    ..RelOpts::default()
                },
            ),
        ],
        ..ProviderOutput::default()
    }
}

#[test]
fn rust_glob_and_qualified_type_refs_report_named_using_files_gap() {
    let (engine, _) = run(Snapshot::default(), vec![rust_gap_fixture()]);
    let result = engine
        .query_all(&json!([["extensions", {"kind": "export-index"}]]))
        .unwrap();
    let widget = result
        .items
        .iter()
        .find(|item| item.name.as_deref() == Some("Widget"))
        .unwrap()
        .attrs
        .as_ref()
        .unwrap();
    assert_eq!(widget["usingFiles"].as_u64(), Some(1));
    let details: Vec<&str> = result
        .limits
        .iter()
        .filter(|limit| limit.provider == "export-discovery")
        .map(|limit| limit.detail.as_str())
        .collect();
    assert!(
        details.iter().any(|d| d.contains("Widget")
            && d.contains("src/parent/child.rs")
            && d.contains("src/direct.rs")
            && d.contains("src/alias.rs")),
        "expected named gap covering pub-use glob, qualified type ref, and alias, got: {details:?}"
    );
    assert!(
        !details.iter().any(|d| d.contains("src/std_user.rs")),
        "std::io::Error must not trigger a gap for local Error: {details:?}"
    );
}
