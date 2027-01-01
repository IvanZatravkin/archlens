use archlens_query::EngineQuery;
use archlens_types::Snapshot;
use archlens_types::graph::ProviderOutput;
use serde_json::json;

use super::super::EXTERNAL_JSX;
use super::{EntOpts, RelOpts, at, ent, rel, run};

fn jsx_entities() -> Vec<archlens_types::EngineEntity> {
    let module = ent(
        "typescript",
        "ts:m:p",
        "module",
        "production",
        at("src/Panel.tsx", 1, 1, 1, 1),
        EntOpts {
            name: Some("Panel.tsx"),
            ..EntOpts::default()
        },
    );
    let panel = ent(
        "typescript",
        "ts:d:p",
        "declaration",
        "function",
        at("src/Panel.tsx", 2, 1, 2, 80),
        EntOpts {
            name: Some("Panel"),
            exported: Some(true),
            ..EntOpts::default()
        },
    );
    let local = ent(
        "typescript",
        "ts:d:l",
        "declaration",
        "function",
        at("src/local.tsx", 1, 1, 1, 1),
        EntOpts {
            name: Some("Local"),
            exported: Some(true),
            ..EntOpts::default()
        },
    );
    let site = |id, name, column| {
        ent(
            "typescript",
            id,
            "site",
            "jsx",
            at("src/Panel.tsx", 2, column, 2, column + 5),
            EntOpts {
                text: Some(name),
                ..EntOpts::default()
            },
        )
    };
    vec![
        module,
        panel,
        local,
        site("ts:j:b", "InfoBadge", 36),
        site("ts:j:k", "Kit", 49),
        site("ts:j:l", "Local", 56),
        site("ts:j:m", "Mystery", 65),
    ]
}

fn jsx_relations() -> Vec<archlens_types::EngineRelation> {
    let external = |id, name, path, column| {
        rel(
            "typescript",
            "jsx",
            id,
            None,
            true,
            at("src/Panel.tsx", 2, column, 2, column + 5),
            RelOpts {
                external: Some(true),
                attrs: Some(json!({"targetFile": path, "targetName": name})),
                ..RelOpts::default()
            },
        )
    };
    vec![
        rel(
            "typescript",
            "contains",
            "ts:d:p",
            Some("ts:j:b"),
            true,
            at("src/Panel.tsx", 2, 36, 2, 49),
            RelOpts::default(),
        ),
        rel(
            "typescript",
            "contains",
            "ts:d:p",
            Some("ts:j:k"),
            true,
            at("src/Panel.tsx", 2, 49, 2, 56),
            RelOpts::default(),
        ),
        rel(
            "typescript",
            "imports",
            "ts:m:p",
            None,
            true,
            at("src/Panel.tsx", 1, 1, 1, 46),
            RelOpts {
                external: Some(true),
                attrs: Some(json!({"specifier": "@acme/ui/v1", "packageName": "@acme/ui"})),
                ..RelOpts::default()
            },
        ),
        external("ts:j:b", "Badge", "node_modules/@acme/ui/v1/index.d.ts", 36),
        external("ts:j:k", "Kit", "node_modules/@acme/kit/index.d.ts", 49),
        rel(
            "typescript",
            "jsx",
            "ts:j:l",
            Some("ts:d:l"),
            true,
            at("src/Panel.tsx", 2, 56, 2, 65),
            RelOpts {
                attrs: Some(json!({"targetName": "Local"})),
                ..RelOpts::default()
            },
        ),
        rel(
            "typescript",
            "jsx",
            "ts:j:m",
            None,
            false,
            at("src/Panel.tsx", 2, 65, 2, 76),
            RelOpts {
                attrs: Some(json!({"targetName": "Mystery"})),
                ..RelOpts::default()
            },
        ),
    ]
}

fn jsx_output() -> ProviderOutput {
    ProviderOutput {
        provider: "typescript".into(),
        collected: [
            "module",
            "declaration",
            "imports",
            "site:jsx",
            "relation:jsx",
        ]
        .map(str::to_string)
        .into(),
        entities: jsx_entities(),
        relations: jsx_relations(),
        ..ProviderOutput::default()
    }
}

#[test]
fn external_jsx_uses_compiler_target_and_keeps_site_location() {
    let panel = "import { Badge as InfoBadge } from '@acme/ui';\nexport function Panel() { return <><InfoBadge /><Kit /><Local /><Mystery /></>; }\n";
    let (engine, output) = run(
        Snapshot {
            files: [("src/Panel.tsx".into(), panel.into())].into(),
            ..Snapshot::default()
        },
        vec![jsx_output()],
    );
    assert!(output.collected.contains(EXTERNAL_JSX.kind));
    let result = engine
        .query_all(&json!([["extensions", {"kind": "external-jsx"}]]))
        .unwrap();
    let badge = result
        .items
        .iter()
        .find(|item| item.name.as_deref() == Some("Badge"))
        .unwrap();
    assert_eq!(
        (
            result.items.len(),
            badge.attrs.as_ref().unwrap()["package"].as_str(),
            badge.attrs.as_ref().unwrap()["component"].as_str()
        ),
        (2, Some("@acme/ui/v1"), Some("Panel"))
    );
    assert_eq!(
        (
            badge.kind.as_str(),
            badge.subkind.as_deref(),
            badge.certainty.as_str()
        ),
        ("extension", Some("external-jsx"), "compiler")
    );
    assert_eq!(
        (
            badge.location.file.as_str(),
            badge.location.line,
            badge.location.column
        ),
        ("src/Panel.tsx", 2, 36)
    );
    assert!(
        result
            .limits
            .iter()
            .any(|limit| limit.detail.contains("Mystery"))
    );
    assert_eq!(
        engine
            .query_all(&json!([["sites", {"kind": "jsx", "target": {"name": "Local"}}]]))
            .unwrap()
            .items
            .len(),
        1
    );
}

fn subpath_output() -> ProviderOutput {
    let mut output = jsx_output();
    output.entities = vec![
        ent(
            "typescript",
            "ts:m:p",
            "module",
            "production",
            at("src/Page.tsx", 1, 1, 1, 1),
            EntOpts {
                name: Some("Page.tsx"),
                ..EntOpts::default()
            },
        ),
        ent(
            "typescript",
            "ts:d:p",
            "declaration",
            "function",
            at("src/Page.tsx", 3, 1, 3, 50),
            EntOpts {
                name: Some("Page"),
                exported: Some(true),
                ..EntOpts::default()
            },
        ),
        ent(
            "typescript",
            "ts:j:h",
            "site",
            "jsx",
            at("src/Page.tsx", 3, 30, 3, 38),
            EntOpts {
                text: Some("Hint"),
                ..EntOpts::default()
            },
        ),
        ent(
            "typescript",
            "ts:j:c",
            "site",
            "jsx",
            at("src/Page.tsx", 3, 39, 3, 47),
            EntOpts {
                text: Some("Card"),
                ..EntOpts::default()
            },
        ),
    ];
    let imp = |line, spec, pkg| {
        rel(
            "typescript",
            "imports",
            "ts:m:p",
            None,
            true,
            at("src/Page.tsx", line, 1, line, 32),
            RelOpts {
                external: Some(true),
                attrs: Some(json!({"specifier": spec, "packageName": pkg})),
                ..RelOpts::default()
            },
        )
    };
    let ext = |id, col, file, name| {
        rel(
            "typescript",
            "jsx",
            id,
            None,
            true,
            at("src/Page.tsx", 3, col, 3, col + 8),
            RelOpts {
                external: Some(true),
                attrs: Some(json!({"targetFile": file, "targetName": name})),
                ..RelOpts::default()
            },
        )
    };
    output.relations = vec![
        rel(
            "typescript",
            "contains",
            "ts:d:p",
            Some("ts:j:h"),
            true,
            at("src/Page.tsx", 3, 30, 3, 38),
            RelOpts::default(),
        ),
        rel(
            "typescript",
            "contains",
            "ts:d:p",
            Some("ts:j:c"),
            true,
            at("src/Page.tsx", 3, 39, 3, 47),
            RelOpts::default(),
        ),
        imp(1, "@acme/ui/styles.css", "@acme/ui"),
        imp(2, "@acme/kit/v1", "@acme/kit"),
        ext("ts:j:h", 30, "node_modules/@acme/ui/index.d.ts", "default"),
        ext("ts:j:c", 39, "node_modules/@acme/kit/v2/Card.d.ts", "Card"),
    ];
    output
}

#[test]
fn default_export_uses_operand_and_unrelated_subpath_is_not_guessed() {
    let page = "import '@acme/ui/styles.css';\nimport { A } from '@acme/kit/v1';\nexport function Page() { return <><Hint /><Card /></>; }\n";
    let (engine, _) = run(
        Snapshot {
            files: [("src/Page.tsx".into(), page.into())].into(),
            ..Snapshot::default()
        },
        vec![subpath_output()],
    );
    let result = engine
        .query_all(&json!([["extensions", {"kind": "external-jsx"}]]))
        .unwrap();
    let pkg = |name| {
        result
            .items
            .iter()
            .find(|item| item.name.as_deref() == Some(name))
            .and_then(|item| item.attrs.as_ref()?.get("package")?.as_str())
    };
    assert_eq!(
        (pkg("Hint"), pkg("Card")),
        (Some("@acme/ui"), Some("@acme/kit"))
    );
}
