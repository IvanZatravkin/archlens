use archlens_query::EngineQuery;
use archlens_types::Snapshot;
use archlens_types::graph::ProviderOutput;
use serde_json::json;

use super::{EntOpts, RelOpts, at, ent, rel, run};

fn rust_output() -> ProviderOutput {
    ProviderOutput {
        provider: "rust".into(),
        collected: [
            "module",
            "declaration",
            "imports",
            "relation:calls",
            "site:use",
        ]
        .map(str::to_string)
        .into(),
        entities: rust_entities(),
        relations: rust_relations(),
        ..ProviderOutput::default()
    }
}

fn rust_entities() -> Vec<archlens_types::EngineEntity> {
    let module = |id, file| {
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
    };
    vec![
        module("rs:m:inner", "src/inner.rs"),
        module("rs:m:lib", "src/lib.rs"),
        module("rs:m:c", "src/c.rs"),
        ent(
            "rust",
            "rs:d:f",
            "declaration",
            "function",
            at("src/inner.rs", 3, 1, 3, 13),
            EntOpts {
                name: Some("f"),
                exported: Some(true),
                attrs: Some(json!({"signature": "() -> ()"})),
                ..EntOpts::default()
            },
        ),
        ent(
            "rust",
            "rs:d:rate",
            "declaration",
            "class",
            at("src/inner.rs", 4, 1, 4, 30),
            EntOpts {
                name: Some("Rate"),
                exported: Some(true),
                ..EntOpts::default()
            },
        ),
        ent(
            "rust",
            "rs:d:glob",
            "declaration",
            "class",
            at("src/inner.rs", 5, 1, 5, 22),
            EntOpts {
                name: Some("GlobItem"),
                exported: Some(true),
                ..EntOpts::default()
            },
        ),
        ent(
            "rust",
            "rs:s:re",
            "site",
            "use",
            at("src/lib.rs", 1, 16, 1, 20),
            EntOpts {
                text: Some("inner::Rate"),
                attrs: Some(json!({"resolution": "local"})),
                ..EntOpts::default()
            },
        ),
        ent(
            "rust",
            "rs:s:gu",
            "site",
            "use",
            at("src/c.rs", 2, 12, 2, 20),
            EntOpts {
                text: Some("crate::GlobItem"),
                attrs: Some(json!({"resolution": "unverified"})),
                ..EntOpts::default()
            },
        ),
    ]
}

fn rust_relations() -> Vec<archlens_types::EngineRelation> {
    vec![
        rel(
            "rust",
            "re-exports",
            "rs:m:lib",
            Some("rs:m:inner"),
            true,
            at("src/lib.rs", 1, 1, 1, 35),
            RelOpts {
                site: Some("rs:s:re"),
                attrs: Some(
                    json!({"targetFile": "src/inner.rs", "targetName": "Rate", "alias": "PublicRate"}),
                ),
                ..RelOpts::default()
            },
        ),
        rel(
            "rust",
            "re-exports",
            "rs:m:lib",
            Some("rs:m:inner"),
            true,
            at("src/lib.rs", 2, 1, 2, 18),
            RelOpts {
                attrs: Some(json!({"targetFile": "src/inner.rs"})),
                ..RelOpts::default()
            },
        ),
        rel(
            "rust",
            "imports",
            "rs:m:c",
            Some("rs:m:lib"),
            true,
            at("src/c.rs", 1, 1, 1, 20),
            RelOpts {
                attrs: Some(json!({"targetFile": "src/lib.rs", "targetName": "PublicRate"})),
                ..RelOpts::default()
            },
        ),
        rel(
            "rust",
            "imports",
            "rs:m:c",
            Some("rs:m:lib"),
            true,
            at("src/c.rs", 2, 1, 2, 21),
            RelOpts {
                site: Some("rs:s:gu"),
                attrs: Some(json!({"targetFile": "src/lib.rs", "targetName": "GlobItem"})),
                ..RelOpts::default()
            },
        ),
    ]
}

#[test]
fn rust_reexport_users_exclude_barrel_file() {
    let snapshot = Snapshot {
        files: [
            (
                "src/inner.rs".into(),
                "/// Summary.\n#[inline]\npub fn f() {}\npub struct Rate { pub v: u32 }\npub struct GlobItem;\n".into(),
            ),
            (
                "src/lib.rs".into(),
                "pub use inner::Rate as PublicRate;\npub use inner::*;\n".into(),
            ),
        ]
        .into(),
        ..Snapshot::default()
    };
    let (engine, _) = run(snapshot, vec![rust_output()]);
    let result = engine
        .query_all(&json!([["extensions", {"kind": "export-index"}]]))
        .unwrap();
    let function = result
        .items
        .iter()
        .find(|item| item.name.as_deref() == Some("f"))
        .unwrap()
        .attrs
        .as_ref()
        .unwrap();
    let rate = result
        .items
        .iter()
        .find(|item| item.name.as_deref() == Some("Rate"))
        .unwrap()
        .attrs
        .as_ref()
        .unwrap();
    let glob = result
        .items
        .iter()
        .find(|item| item.name.as_deref() == Some("GlobItem"))
        .unwrap()
        .attrs
        .as_ref()
        .unwrap();
    assert_eq!(
        (
            function["doc"].as_str(),
            function["usingFiles"].as_u64(),
            rate["signature"].as_str(),
            rate["usingFiles"].as_u64(),
            glob["usingFiles"].as_u64()
        ),
        (
            Some("Summary."),
            Some(0),
            Some("pub struct Rate"),
            Some(1),
            Some(1)
        )
    );
}

#[test]
fn rust_qualified_call_through_reexport_counts_caller_not_barrel() {
    let module = |id, file| {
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
    };
    let output = ProviderOutput {
        provider: "rust".into(),
        collected: [
            "module",
            "declaration",
            "imports",
            "relation:calls",
            "site:use",
        ]
        .map(str::to_string)
        .into(),
        entities: vec![
            module("rs:m:inner", "src/inner.rs"),
            module("rs:m:lib", "src/lib.rs"),
            module("rs:m:caller", "src/caller.rs"),
            module("rs:m:other", "src/other.rs"),
            ent(
                "rust",
                "rs:d:run",
                "declaration",
                "function",
                at("src/inner.rs", 1, 1, 1, 20),
                EntOpts {
                    name: Some("run_step"),
                    exported: Some(true),
                    ..EntOpts::default()
                },
            ),
            ent(
                "rust",
                "rs:s:call",
                "site",
                "call",
                at("src/caller.rs", 2, 5, 2, 20),
                EntOpts {
                    text: Some("lib::run_step()"),
                    ..EntOpts::default()
                },
            ),
            ent(
                "rust",
                "rs:s:member",
                "site",
                "call",
                at("src/other.rs", 2, 5, 2, 20),
                EntOpts {
                    text: Some("Thing::run_step()"),
                    ..EntOpts::default()
                },
            ),
        ],
        relations: vec![
            rel(
                "rust",
                "re-exports",
                "rs:m:lib",
                Some("rs:m:inner"),
                true,
                at("src/lib.rs", 1, 1, 1, 25),
                RelOpts {
                    attrs: Some(json!({"targetFile": "src/inner.rs", "targetName": "run_step"})),
                    ..RelOpts::default()
                },
            ),
            rel(
                "rust",
                "calls",
                "rs:s:call",
                Some("rs:m:lib"),
                true,
                at("src/caller.rs", 2, 5, 2, 20),
                RelOpts {
                    attrs: Some(json!({"targetFile": "src/lib.rs", "targetName": "run_step"})),
                    ..RelOpts::default()
                },
            ),
            rel(
                "rust",
                "calls",
                "rs:s:member",
                Some("rs:mem:other"),
                true,
                at("src/other.rs", 2, 5, 2, 20),
                RelOpts {
                    attrs: Some(json!({"targetFile": "src/inner.rs", "targetName": "run_step"})),
                    ..RelOpts::default()
                },
            ),
        ],
        ..ProviderOutput::default()
    };
    let (engine, _) = run(Snapshot::default(), vec![output]);
    let result = engine
        .query_all(&json!([["extensions", {"kind": "export-index"}]]))
        .unwrap();
    let run_step = result
        .items
        .iter()
        .find(|item| item.name.as_deref() == Some("run_step"))
        .unwrap()
        .attrs
        .as_ref()
        .unwrap();
    assert_eq!(run_step["usingFiles"].as_u64(), Some(1));
}
