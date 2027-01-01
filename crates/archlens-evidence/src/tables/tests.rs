use archlens_engine::to_engine_snapshot;
use archlens_query::EngineQuery;
use archlens_types::graph::ProviderOutput;
use archlens_types::{EngineEntity, EngineSnapshot};
use serde_json::{Value, json};

use super::super::{
    ActivityCommit, ActivityDelta, ExtraInputs, Inputs, collect, engine, file_location,
};
use super::{BY_COMMIT, BY_FILE, BY_SYMBOL, DataTable, TableKey, TableRow};

fn head(files: &[&str]) -> EngineSnapshot {
    let mut s = to_engine_snapshot(&Default::default(), &Default::default());
    s.revision = Some("rev-1".into());
    for f in files {
        s.inventory.push((*f).into());
        s.files.insert((*f).into(), String::new());
    }
    s
}

fn row(key: &str, values: Value) -> TableRow {
    TableRow {
        key: key.into(),
        values: values.as_object().cloned().unwrap(),
    }
}

fn tbl(name: &str, key: TableKey, rev: &str, origin: &str, rows: Vec<TableRow>) -> DataTable {
    DataTable {
        name: name.into(),
        key,
        revision: rev.into(),
        date: "2026-12-30".into(),
        origin: origin.into(),
        rows,
    }
}

fn run_collect(
    h: &EngineSnapshot,
    code: &[ProviderOutput],
    extra: Option<&ExtraInputs<'_>>,
) -> Option<ProviderOutput> {
    let inputs = Inputs {
        history: None,
        measured: None,
        runtime: None,
        changed: None,
        extra,
    };
    collect(h, code, inputs)
        .find(|(p, _)| *p == BY_FILE.provider)
        .map(|(_, r)| r.unwrap())
}

fn entity(
    id: &str,
    provider: &str,
    kind: &str,
    subkind: Option<&str>,
    file: Option<&str>,
) -> EngineEntity {
    EngineEntity {
        id: id.into(),
        provider: provider.into(),
        kind: kind.into(),
        subkind: subkind.map(str::to_string),
        name: None,
        qualified_name: None,
        exported: None,
        location: file_location(file),
        certainty: "measured".into(),
        text: None,
        attrs: Some(json!({})),
    }
}

fn file_table_fixture() -> Vec<DataTable> {
    vec![
        tbl(
            "render",
            TableKey::File,
            "rev-1",
            "bench",
            vec![
                row("src/a.ts", json!({"ms": 12.5, "note": null})),
                row("src/b.ts", json!({"ms": 3.0})),
            ],
        ),
        tbl(
            "causes",
            TableKey::File,
            "rev-1",
            "ledger",
            vec![row("src/a.ts", json!({"cause": "retry"}))],
        ),
        tbl(
            "dup",
            TableKey::File,
            "rev-1",
            "m",
            vec![
                row("src/a.ts", json!({"v": 1})),
                row("src/a.ts", json!({"v": 2})),
                row("src/b.ts", json!({"origin": "x"})),
                row(" ", json!({"v": 3})),
            ],
        ),
        tbl(
            "edge",
            TableKey::File,
            "rev-1",
            "m",
            vec![
                row("src/missing.ts", json!({"v": 4})),
                row("src/b.ts", json!({"bad": [1]})),
            ],
        ),
        tbl(
            "stale",
            TableKey::File,
            "old",
            "m",
            vec![row("src/a.ts", json!({"v": 5}))],
        ),
        tbl(
            "same",
            TableKey::File,
            "rev-1",
            "m",
            vec![row("src/a.ts", json!({"v": 6}))],
        ),
        tbl(
            "same",
            TableKey::File,
            "rev-1",
            "m",
            vec![row("src/b.ts", json!({"v": 7}))],
        ),
        tbl(
            "collision",
            TableKey::File,
            "old",
            "m",
            vec![row("src/a.ts", json!({"v": 8}))],
        ),
        tbl(
            "collision",
            TableKey::File,
            "rev-1",
            "m",
            vec![row("src/b.ts", json!({"v": 9}))],
        ),
    ]
}

#[test]
fn file_tables_attach_independently_and_report_gaps() {
    let h = head(&["src/a.ts", "src/b.ts"]);
    assert!(run_collect(&h, &[], None).is_none());
    let tables = file_table_fixture();
    let x = ExtraInputs {
        activity: None,
        max_commit_files: 50,
        tables: Some(&tables),
        llvm_cov: None,
        jest: None,
        tag_dimensions: None,
    };
    let eng = engine(&h, vec![run_collect(&h, &[], Some(&x)).unwrap()]);
    let res = eng
        .query_all(&json!([
            ["repositoryFiles", "src/*.ts"],
            ["attach", {"kind": BY_FILE.kind, "table": "render", "as": "r"}],
            ["attach", {"kind": BY_FILE.kind, "table": "causes", "as": "c"}]
        ]))
        .unwrap();
    let a = res
        .items
        .iter()
        .find(|i| i.location.file == "src/a.ts")
        .unwrap()
        .attrs
        .as_ref()
        .unwrap();
    assert_eq!(
        (
            &a["r.ms"],
            &a["r.note"],
            &a["r.origin"],
            &a["r.key"],
            &a["c.cause"]
        ),
        (
            &json!(12.5),
            &Value::Null,
            &json!("bench"),
            &json!("src/a.ts"),
            &json!("retry")
        )
    );
    assert_eq!(res.unmeasured[0].name, "c");
    assert_eq!(
        eng.query_all(&json!([["extensions", {"kind": BY_FILE.kind, "name": "render"}]]))
            .unwrap()
            .items
            .len(),
        2
    );
    assert_eq!(eng.query_all(&json!([["repositoryFiles", "src/a.ts"], ["attach", {"kind": BY_FILE.kind, "table": "missing", "as": "m"}]])).unwrap().unmeasured.len(), 1);
    assert_eq!(eng.query_all(&json!([["repositoryFiles", "src/a.ts"], ["attach", {"kind": BY_FILE.kind, "table": " ", "as": "m"}]])).unwrap_err().code, "invalid-step");
    let ext = eng
        .query_all(&json!([["extensions", {"kind": BY_FILE.kind}]]))
        .unwrap();
    assert_eq!(
        ext.items
            .iter()
            .filter(|e| e.name.as_deref() != Some("render") && e.name.as_deref() != Some("causes"))
            .count(),
        1
    );
    for needle in [
        "duplicate rows for key \"src/a.ts\"",
        "origin",
        "blank key",
        "src/missing.ts",
        "bad",
        "\"stale\" revision \"old\"",
        "\"same\" (table-by-file) is defined 2 times",
        "\"collision\" (table-by-file) is defined 2 times",
    ] {
        assert!(
            ext.limits.iter().any(|l| l.detail.contains(needle)),
            "missing {needle}: {:?}",
            ext.limits
        );
    }
}

fn symbol_and_commit_fixture(
    sha: &str,
    lineage_sha: &str,
) -> (Vec<ProviderOutput>, Vec<ActivityCommit>, Vec<DataTable>) {
    let code = vec![ProviderOutput {
        provider: "typescript".into(),
        entities: vec![
            entity(
                "d:a",
                "typescript",
                "declaration",
                Some("function"),
                Some("src/a.ts"),
            ),
            entity(
                "member:a",
                "typescript",
                "member",
                Some("method"),
                Some("src/a.ts"),
            ),
            entity("m:a", "typescript", "module", None, Some("src/a.ts")),
        ],
        ..Default::default()
    }];
    let act = vec![
        ActivityCommit {
            id: sha.into(),
            parents: vec![],
            author_date: "2026-12-30".into(),
            commit_date: "2026-12-30".into(),
            title: "t".into(),
            files: vec![],
            lineage_only: false,
        },
        ActivityCommit {
            id: lineage_sha.into(),
            parents: vec![sha.into()],
            author_date: "2026-12-30".into(),
            commit_date: "2026-12-30".into(),
            title: "lineage merge".into(),
            files: vec![ActivityDelta {
                old_path: Some("src/a.ts".into()),
                new_path: Some("src/a.ts".into()),
                added: Some(1),
                deleted: Some(0),
                binary: false,
            }],
            lineage_only: true,
        },
    ];
    let tables = vec![
        tbl(
            "sym",
            TableKey::Symbol,
            "rev-1",
            "p",
            vec![
                row("d:a", json!({"w": 2})),
                row("member:a", json!({"w": 3})),
                row("m:a", json!({"w": 4})),
                row("d:gone", json!({"w": 5})),
            ],
        ),
        tbl(
            "cmt",
            TableKey::Commit,
            "rev-1",
            "l",
            vec![
                row(sha, json!({"c": "retry"})),
                row(lineage_sha, json!({"c": "lineage"})),
                row(&format!("git-commit:{sha}"), json!({"c": "bad"})),
                row("1111111", json!({"c": "short"})),
            ],
        ),
    ];
    (code, act, tables)
}

#[test]
fn symbol_and_commit_tables_validate_joins_and_bad_keys() {
    let h = head(&["src/a.ts"]);
    let sha = "1111111111111111111111111111111111111111";
    let lineage_sha = "2222222222222222222222222222222222222222";
    let (code, act, tables) = symbol_and_commit_fixture(sha, lineage_sha);
    let x = ExtraInputs {
        activity: Some(&act),
        max_commit_files: 50,
        tables: Some(&tables),
        llvm_cov: None,
        jest: None,
        tag_dimensions: None,
    };
    let out = run_collect(&h, &code, Some(&x)).unwrap();
    let commits = ProviderOutput {
        provider: "git-activity".into(),
        collected: ["git-commit".to_string()].into(),
        entities: vec![entity(
            &format!("git-commit:{sha}"),
            "git-activity",
            "extension",
            Some("git-commit"),
            None,
        )],
        ..Default::default()
    };
    let eng = engine(&h, [code, vec![commits, out]].concat());
    let sym = eng.query_all(&json!([["declarations"], ["attach", {"kind": BY_SYMBOL.kind, "table": "sym", "as": "s"}]])).unwrap();
    assert_eq!(sym.items[0].attrs.as_ref().unwrap()["s.w"], json!(2));
    for needle in ["member:a", "m:a", "d:gone"] {
        assert!(sym.limits.iter().any(|l| l.detail.contains(needle)));
    }
    let cmt = eng.query_all(&json!([["extensions", {"kind": "git-commit"}], ["attach", {"kind": BY_COMMIT.kind, "table": "cmt", "as": "c"}]])).unwrap();
    assert_eq!(
        (
            &cmt.items[0].attrs.as_ref().unwrap()["c.c"],
            &cmt.items[0].attrs.as_ref().unwrap()["c.key"]
        ),
        (&json!("retry"), &json!(sha))
    );
    for needle in [format!("git-commit:{sha}"), "1111111".into()] {
        assert!(cmt.limits.iter().any(|l| l.detail.contains(&needle)));
    }
    assert!(cmt.limits.iter().any(|l| l.detail.contains(lineage_sha)));
    let no_act = run_collect(
        &h,
        &[],
        Some(&ExtraInputs {
            activity: None,
            max_commit_files: 50,
            tables: Some(&tables[1..]),
            llvm_cov: None,
            jest: None,
            tag_dimensions: None,
        }),
    )
    .unwrap();
    assert!(
        no_act
            .entities
            .iter()
            .all(|e| e.attrs.as_ref().unwrap().get("joinKey").is_none())
    );
    assert!(
        no_act
            .limits
            .iter()
            .any(|l| l.detail.contains("no captured commit series"))
    );
}
