use archlens_engine::to_engine_snapshot;
use archlens_query::EngineQuery;
use archlens_types::graph::ProviderOutput;
use archlens_types::{EngineEntity, Snapshot};
use indexmap::IndexMap;
use serde_json::{Value, json};

use super::super::{Capture, ExtraInputs, Inputs, engine};
use super::{CoverageInput, JEST, LLVM, SOURCE};

fn fn_ent(
    id: &str,
    provider: &str,
    name: &str,
    file: &str,
    s: (u32, u32, u32, u32),
) -> EngineEntity {
    serde_json::from_value(json!({"id": id, "provider": provider, "kind": "declaration", "subkind": "function", "name": name, "certainty": "syntax", "location": {"file": file, "line": s.0, "column": s.1, "endLine": s.2, "endColumn": s.3}})).unwrap()
}

fn input(path: &str, revision: &str, json: Option<Value>, error: Option<&str>) -> CoverageInput {
    CoverageInput {
        path: path.into(),
        root: "/repo".into(),
        revision: revision.into(),
        json,
        error: error.map(str::to_owned),
    }
}

fn run(
    rev: Option<&str>,
    files: &[(&str, &str)],
    entities: Vec<EngineEntity>,
    llvm_cov: Option<&CoverageInput>,
    jest: Option<&CoverageInput>,
) -> (
    archlens_types::EngineSnapshot,
    ProviderOutput,
    ProviderOutput,
) {
    let head = to_engine_snapshot(
        &Snapshot {
            revision: rev.map(str::to_owned),
            files: files
                .iter()
                .map(|(k, v)| ((*k).into(), (*v).into()))
                .collect(),
            ..Snapshot::default()
        },
        &Default::default(),
    );
    let code = ProviderOutput {
        provider: "code".into(),
        entities,
        collected: ["declaration".into()].into(),
        ..ProviderOutput::default()
    };
    let extra = ExtraInputs {
        activity: None,
        max_commit_files: 50,
        tables: None,
        llvm_cov,
        jest,
        tag_dimensions: None,
    };
    let out = (SOURCE.collect)(&Capture {
        head: &head,
        code: std::slice::from_ref(&code),
        inputs: Inputs {
            history: None,
            measured: None,
            runtime: None,
            changed: None,
            extra: Some(&extra),
        },
    })
    .unwrap()
    .unwrap();
    (head, code, out)
}

#[test]
fn hits_closure_and_query_join() {
    let files = [
        (
            "src/lib.rs",
            "pub fn hot() -> i32 {\n    1\n}\npub fn cold() -> i32 {\n    0\n}\n",
        ),
        (
            "src/math.ts",
            "export function add(a: number, b: number) {\n  return a + b;\n}\n",
        ),
    ];
    let ents = vec![
        fn_ent("rust:hot", "rust", "hot", "src/lib.rs", (1, 1, 3, 2)),
        fn_ent("rust:cold", "rust", "cold", "src/lib.rs", (4, 1, 6, 2)),
        fn_ent("ts:add", "typescript", "add", "src/math.ts", (1, 1, 3, 2)),
    ];
    let llvm = input(
        "llvm.json",
        "rev1",
        Some(
            json!({"version": "2.0.1", "type": "llvm.coverage.json.export", "data": [{"files": [{"filename": "/repo/src/lib.rs"}], "functions": [
                {"name": "_RNvC3hot", "count": 7, "filenames": ["/repo/src/lib.rs"], "regions": [[1, 21, 3, 2, 7, 0, 0, 0]]},
                {"name": "_RNvC4cold", "count": 0, "filenames": ["/repo/src/lib.rs"], "regions": [[4, 22, 6, 2, 0, 0, 0, 0]]},
                {"name": "crate::hot::{{closure}}", "count": 3, "filenames": ["/repo/src/lib.rs"], "regions": [[2, 5, 2, 6, 3, 0, 0, 0]]}
            ]}]}),
        ),
        None,
    );
    let jest = input(
        "coverage-final.json",
        "rev1",
        Some(
            json!({"/repo/src/math.ts": {"path": "/repo/src/math.ts", "fnMap": {"0": {"name": "add", "loc": {"start": {"line": 1, "column": 42}, "end": {"line": 3, "column": 1}}}}, "f": {"0": 4}}}),
        ),
        None,
    );
    let (head, code, out) = run(Some("rev1"), &files, ents, Some(&llvm), Some(&jest));
    assert!(
        out.collected.contains(LLVM.kind)
            && out.collected.contains(JEST.kind)
            && out.limits.len() == 1
            && out.limits[0].detail.contains("closure")
    );
    let eng = engine(&head, vec![code, out]);
    let rows: IndexMap<String, Value> = [LLVM.kind, JEST.kind]
        .into_iter()
        .flat_map(|k| {
            eng.query_all(&json!([["extensions", {"kind": k}]]))
                .unwrap()
                .items
        })
        .map(|r| {
            (
                r.attrs.as_ref().unwrap()["joinKey"]
                    .as_str()
                    .unwrap()
                    .into(),
                r.attrs.unwrap(),
            )
        })
        .collect();
    assert_eq!(
        (
            &rows["rust:hot"]["hits"],
            &rows["rust:cold"]["hits"],
            &rows["ts:add"]["hits"]
        ),
        (&json!(7), &json!(0), &json!(4))
    );
}

#[test]
fn outside_missing_revision_and_malformed_gaps() {
    let files = [
        ("src/lib.rs", "pub fn dup() {}\n"),
        ("src/f.ts", "export function f() { return 1; }\n"),
    ];
    let ents = vec![
        fn_ent("rust:dup", "rust", "dup", "src/lib.rs", (1, 1, 1, 16)),
        fn_ent("ts:f", "typescript", "f", "src/f.ts", (1, 1, 1, 34)),
    ];
    let llvm_out = input(
        "llvm.json",
        "rev1",
        Some(
            json!({"type": "llvm.coverage.json.export", "data": [{"functions": [
                {"name": "sib", "count": 2, "filenames": ["/repo2/src/lib.rs"], "regions": [[1, 1, 1, 16, 2, 0, 0, 0]]},
                {"name": "miss", "count": 3, "filenames": ["/repo/src/missing.rs"], "regions": [[1, 1, 1, 16, 3, 0, 0, 0]]},
                {"name": "dup<i32>", "count": 2, "filenames": ["/repo/src/lib.rs"], "regions": [[1, 1, 1, 16, 2, 0, 0, 0]]},
                {"name": "dup<u64>", "count": 5, "filenames": ["/repo/src/lib.rs"], "regions": [[1, 1, 1, 16, 5, 0, 0, 0]]}
            ]}]}),
        ),
        None,
    );
    let jest_out = input(
        "coverage-final.json",
        "rev1",
        Some(json!({
            "/repo/../outside.ts": {"path": "/repo/../outside.ts", "fnMap": {}, "f": {}},
            "/repo/src/missing.ts": {"path": "/repo/src/missing.ts", "fnMap": {}, "f": {}},
            "/repo/src/f.ts": {"path": "/repo/src/f.ts", "fnMap": {"0": {"loc": {"start": {"line": 1, "column": 20}, "end": {"line": 1, "column": 33}}}}, "f": {"0": "bad"}}
        })),
        None,
    );
    let (_, _, out) = run(
        Some("rev1"),
        &files,
        ents.clone(),
        Some(&llvm_out),
        Some(&jest_out),
    );
    assert!(out.entities.is_empty());
    for needle in [
        "/repo2/src/lib.rs",
        "src/missing.rs",
        "outside.ts",
        "src/missing.ts",
        "Ambiguous",
        "Missing or invalid Jest hit count",
    ] {
        assert!(
            out.limits.iter().any(|l| l.detail.contains(needle)),
            "missing gap: {needle}"
        );
    }
    let rev_bad = input(
        "llvm.json",
        "rev0",
        Some(json!({"type": "llvm.coverage.json.export", "data": [{"functions": []}]})),
        None,
    );
    let (_, _, mismatch) = run(Some("rev1"), &files, ents.clone(), Some(&rev_bad), None);
    assert!(
        mismatch.entities.is_empty()
            && !mismatch.collected.contains(LLVM.kind)
            && mismatch.limits[0].detail.contains("does not match")
    );
    let (_, _, absent) = run(
        Some("rev1"),
        &files,
        ents,
        Some(&input("llvm.json", "rev1", None, Some("denied"))),
        Some(&input("coverage-final.json", "rev1", None, None)),
    );
    assert!(
        absent.entities.is_empty()
            && absent.collected.is_empty()
            && absent.limits.iter().any(|l| l.detail.contains("denied"))
            && absent
                .limits
                .iter()
                .any(|l| l.detail.contains("No coverage JSON loaded"))
    );
}

#[test]
fn mangled_closures_and_interior_spans_do_not_misattribute() {
    let rs = "pub fn hot() -> i32 {\n    let _ = (|| 9)();\n    1\n}\npub fn wrap() -> i32 {\n    2\n}\npub fn ENCODE() -> i32 {\n    3\n}\npub fn call_it<F>(f: F) -> i32 {\n    4\n}\n";
    let files = [("src/lib.rs", rs)];
    let ents = vec![
        fn_ent("rust:hot", "rust", "hot", "src/lib.rs", (1, 1, 4, 2)),
        fn_ent("rust:wrap", "rust", "wrap", "src/lib.rs", (5, 1, 7, 2)),
        fn_ent("rust:encode", "rust", "ENCODE", "src/lib.rs", (8, 1, 10, 2)),
        fn_ent(
            "rust:call_it",
            "rust",
            "call_it",
            "src/lib.rs",
            (11, 1, 13, 2),
        ),
    ];
    let llvm = input(
        "llvm.json",
        "rev1",
        Some(
            json!({"type": "llvm.coverage.json.export", "data": [{"functions": [
                {"name": "_RNvC5hello3hot", "count": 7, "filenames": ["/repo/src/lib.rs"], "regions": [[1, 21, 4, 2, 7, 0, 0, 0]]},
                {"name": "_ZN5crate3hot28_$u7b$$u7b$closure$u7d$$u7d$17h1234567890abcdefE", "count": 9, "filenames": ["/repo/src/lib.rs"], "regions": [[2, 14, 2, 18, 9, 0, 0, 0]]},
                {"name": "_RNCNvC5hello3hot0", "count": 4, "filenames": ["/repo/src/lib.rs"], "regions": [[2, 14, 2, 18, 4, 0, 0, 0]]},
                {"name": "anon_block", "count": 5, "filenames": ["/repo/src/lib.rs"], "regions": [[2, 14, 2, 18, 5, 0, 0, 0]]},
                {"name": "_ZN5crate4wrap28_$u7b$$u7b$coroutine$u7d$$u7d$17h1234567890abcdefE", "count": 6, "filenames": ["/repo/src/lib.rs"], "regions": [[6, 5, 6, 6, 6, 0, 0, 0]]},
                {"name": "_RNvC5hello6ENCODE", "count": 2, "filenames": ["/repo/src/lib.rs"], "regions": [[8, 24, 10, 2, 2, 0, 0, 0]]},
                {"name": "_RINvC5hello7call_itNCNvC5hello4main0EB4_", "count": 8, "filenames": ["/repo/src/lib.rs"], "regions": [[11, 32, 13, 2, 8, 0, 0, 0]]}
            ]}]}),
        ),
        None,
    );
    let (_, _, out) = run(Some("rev1"), &files, ents, Some(&llvm), None);
    let hits: IndexMap<&str, &Value> = out
        .entities
        .iter()
        .map(|e| {
            let a = e.attrs.as_ref().unwrap();
            (a["joinKey"].as_str().unwrap(), &a["hits"])
        })
        .collect();
    assert_eq!(
        (
            hits.get("rust:hot").copied(),
            hits.get("rust:wrap").copied(),
            hits.get("rust:encode").copied(),
            hits.get("rust:call_it").copied()
        ),
        (Some(&json!(7)), None, Some(&json!(2)), Some(&json!(8)))
    );
    for needle in [
        "$u7b$$u7b$closure$u7d$$u7d$",
        "_RNCNvC5hello3hot0",
        "$u7b$$u7b$coroutine$u7d$$u7d$",
        "anon_block",
    ] {
        assert!(
            out.limits.iter().any(|l| l.detail.contains(needle)),
            "missing gap: {needle}"
        );
    }
}

#[test]
fn coverage_roots_duplicates_and_language_registry() {
    let files = [(
        "src/math.js",
        "export function add(a, b) {\n  return a + b;\n}\n",
    )];
    let ents = vec![fn_ent(
        "ts:add",
        "typescript",
        "add",
        "src/math.js",
        (1, 1, 3, 2),
    )];
    let jest_add = json!({"fnMap": {"0": {"loc": {"start": {"line": 1, "column": 26}, "end": {"line": 3, "column": 1}}}}, "f": {"0": 5}});
    let rel = CoverageInput {
        root: "repo".into(),
        ..input(
            "coverage-final.json",
            "rev1",
            Some(json!({"repo/src/math.js": {"fnMap": {}, "f": {}}})),
            None,
        )
    };
    let (_, _, rel_out) = run(Some("rev1"), &files, ents.clone(), None, Some(&rel));
    assert!(
        rel_out.entities.is_empty()
            && !rel_out.collected.contains(JEST.kind)
            && rel_out
                .limits
                .iter()
                .any(|l| l.detail.contains("Invalid coverage root"))
    );
    let win = CoverageInput {
        root: "C:\\repo\\".into(),
        ..input(
            "coverage-final.json",
            "rev1",
            Some(
                json!({"C:\\repo\\src\\math.js": {"path": "C:/repo/src/math.js", "fnMap": jest_add["fnMap"], "f": jest_add["f"]}, "/../a.ts": {"path": "/../b.ts", "fnMap": {}, "f": {}}}),
            ),
            None,
        )
    };
    let (_, _, win_out) = run(Some("rev1"), &files, ents.clone(), None, Some(&win));
    assert!(
        win_out.entities.len() == 1
            && win_out.entities[0].attrs.as_ref().unwrap()["hits"] == json!(5)
            && win_out
                .limits
                .iter()
                .any(|l| l.detail.contains("disagrees"))
    );
    let dup = input(
        "coverage-final.json",
        "rev1",
        Some(
            json!({"/repo/src/math.js": {"path": "/repo/src/math.js", "fnMap": {}, "f": {}}, "/repo/src/./math.js": {"path": "/repo/src/./math.js", "fnMap": {}, "f": {}}}),
        ),
        None,
    );
    let (_, _, dup_out) = run(Some("rev1"), &files, ents, None, Some(&dup));
    assert!(
        dup_out.entities.is_empty()
            && dup_out
                .limits
                .iter()
                .any(|l| l.detail.contains("Duplicate"))
    );
    let wrong_prov = vec![fn_ent(
        "js:add",
        "javascript",
        "add",
        "src/math.js",
        (1, 1, 3, 2),
    )];
    let one = input(
        "coverage-final.json",
        "rev1",
        Some(
            json!({"/repo/src/math.js": {"path": "/repo/src/math.js", "fnMap": jest_add["fnMap"], "f": jest_add["f"]}}),
        ),
        None,
    );
    let (_, _, wrong_out) = run(Some("rev1"), &files, wrong_prov, None, Some(&one));
    assert!(
        wrong_out.entities.is_empty()
            && wrong_out
                .limits
                .iter()
                .any(|l| l.detail.contains("No captured function"))
    );
}
