use archlens_query::EngineQuery;
use archlens_types::Snapshot;
use archlens_types::graph::ProviderOutput;
use serde_json::json;

use super::super::EXPORT_INDEX;
use super::{EntOpts, RelOpts, at, ent, rel, run};

fn ts_output() -> ProviderOutput {
    let collected = [
        "module",
        "declaration",
        "imports",
        "heritage",
        "relation:calls",
        "relation:constructs",
        "relation:jsx",
        "relation:references",
        "relation:type-references",
    ];
    ProviderOutput {
        provider: "typescript".into(),
        collected: collected.map(str::to_string).into(),
        entities: ts_entities(),
        relations: ts_relations(),
        ..ProviderOutput::default()
    }
}

fn ts_entities() -> Vec<archlens_types::EngineEntity> {
    vec![
        ent(
            "typescript",
            "ts:d:rate",
            "declaration",
            "function",
            at("src/math.ts", 2, 1, 2, 65),
            EntOpts {
                name: Some("formatRate"),
                exported: Some(true),
                ..EntOpts::default()
            },
        ),
        ent(
            "typescript",
            "ts:d:other",
            "declaration",
            "function",
            at("src/math.ts", 3, 1, 3, 45),
            EntOpts {
                name: Some("other"),
                exported: Some(true),
                ..EntOpts::default()
            },
        ),
        ent(
            "typescript",
            "ts:d:base",
            "declaration",
            "class",
            at("src/math.ts", 4, 1, 4, 25),
            EntOpts {
                name: Some("Base"),
                exported: Some(true),
                ..EntOpts::default()
            },
        ),
        ent(
            "typescript",
            "ts:d:sub",
            "declaration",
            "class",
            at("src/sub.ts", 1, 1, 1, 30),
            EntOpts {
                name: Some("Sub"),
                exported: Some(true),
                ..EntOpts::default()
            },
        ),
        ent(
            "typescript",
            "ts:s:self",
            "site",
            "call",
            at("src/math.ts", 2, 50, 2, 60),
            EntOpts {
                text: Some("formatRate"),
                ..EntOpts::default()
            },
        ),
        ent(
            "typescript",
            "ts:s:a1",
            "site",
            "call",
            at("src/a.ts", 1, 1, 1, 10),
            EntOpts {
                text: Some("fmt"),
                ..EntOpts::default()
            },
        ),
        ent(
            "typescript",
            "ts:s:a2",
            "site",
            "call",
            at("src/a.ts", 2, 1, 2, 10),
            EntOpts {
                text: Some("fmt"),
                ..EntOpts::default()
            },
        ),
    ]
}

fn ts_relations() -> Vec<archlens_types::EngineRelation> {
    vec![
        rel(
            "typescript",
            "calls",
            "ts:s:self",
            Some("ts:d:rate"),
            true,
            at("src/math.ts", 2, 50, 2, 60),
            RelOpts::default(),
        ),
        rel(
            "typescript",
            "calls",
            "ts:s:a1",
            Some("ts:d:rate"),
            true,
            at("src/a.ts", 1, 1, 1, 10),
            RelOpts::default(),
        ),
        rel(
            "typescript",
            "calls",
            "ts:s:a2",
            Some("ts:d:rate"),
            true,
            at("src/a.ts", 2, 1, 2, 10),
            RelOpts::default(),
        ),
        rel(
            "typescript",
            "heritage",
            "ts:d:sub",
            Some("ts:d:base"),
            true,
            at("src/sub.ts", 1, 18, 1, 22),
            RelOpts {
                attrs: Some(json!({"heritage": "extends", "targetName": "Base"})),
                ..RelOpts::default()
            },
        ),
    ]
}

#[test]
fn typescript_export_signature_doc_and_distinct_users() {
    let math = "/** Computes hourly rate. */\nexport function formatRate(v: number): string { return `${v}`; }\nexport function other(): number { return 1; }\n";
    let (engine, output) = run(
        Snapshot {
            files: [("src/math.ts".into(), math.into())].into(),
            ..Snapshot::default()
        },
        vec![ts_output()],
    );
    assert!(output.collected.contains(EXPORT_INDEX.kind));
    let result = engine
        .query_all(&json!([["extensions", {"kind": "export-index"}]]))
        .unwrap();
    let rate = result
        .items
        .iter()
        .find(|item| item.name.as_deref() == Some("formatRate"))
        .unwrap()
        .attrs
        .as_ref()
        .unwrap();
    assert_eq!(
        (
            rate["doc"].as_str(),
            rate["signature"].as_str(),
            rate["usingFiles"].as_u64()
        ),
        (
            Some("Computes hourly rate."),
            Some("export function formatRate(v: number): string"),
            Some(1)
        )
    );
    assert!(
        result
            .items
            .iter()
            .find(|item| item.name.as_deref() == Some("other"))
            .unwrap()
            .attrs
            .as_ref()
            .unwrap()
            .get("doc")
            .is_none()
    );
    let base = result
        .items
        .iter()
        .find(|item| item.name.as_deref() == Some("Base"))
        .unwrap()
        .attrs
        .as_ref()
        .unwrap();
    assert_eq!(base["usingFiles"].as_u64(), Some(1));
}

#[test]
fn incomplete_typescript_usage_is_a_gap() {
    let math = "export function formatRate(v: number): string { return `${v}`; }\n";
    let mut code = ts_output();
    code.collected = ["declaration"].map(str::to_string).into();
    let (engine, _) = run(
        Snapshot {
            files: [("src/math.ts".into(), math.into())].into(),
            ..Snapshot::default()
        },
        vec![code],
    );
    let result = engine
        .query_all(&json!([["extensions", {"kind": "export-index"}]]))
        .unwrap();
    assert!(
        result
            .items
            .iter()
            .all(|item| item.attrs.as_ref().unwrap().get("usingFiles").is_none())
    );
    assert!(
        result
            .limits
            .iter()
            .any(|limit| limit.provider == EXPORT_INDEX.provider)
    );
}
