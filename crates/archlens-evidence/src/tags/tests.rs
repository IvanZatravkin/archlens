//! Tests for code-tag lexing, parsing, attachment, and evidence collection.

use archlens_engine::to_engine_snapshot;
use archlens_query::EngineQuery;
use archlens_types::graph::ProviderOutput;
use archlens_types::{EngineEntity, EngineLocation, Snapshot, UncapturedEntry};
use serde_json::{Value, json};

use super::{Capture, SOURCE, lex, parse};
use crate::{ExtraInputs, Inputs};

pub(super) fn ent(
    provider: &str,
    id: &str,
    kind: &str,
    file: &str,
    line: u32,
    name: &str,
) -> EngineEntity {
    let subkind = match kind {
        "module" => "file",
        "member" => "method",
        _ => "function",
    };
    let exported = (kind == "declaration").then_some(true);
    EngineEntity {
        id: id.into(),
        provider: provider.into(),
        kind: kind.into(),
        subkind: Some(subkind.into()),
        name: Some(name.into()),
        qualified_name: None,
        exported,
        location: EngineLocation {
            file: file.into(),
            line,
            column: 1,
            end_line: Some(line),
            end_column: Some(11),
        },
        certainty: "syntax".into(),
        text: None,
        attrs: None,
    }
}

pub(super) fn provider(name: &str, file: &str, rows: &[(&str, &str, u32, &str)]) -> ProviderOutput {
    ProviderOutput {
        provider: name.into(),
        collected: ["module", "declaration", "member"]
            .map(str::to_string)
            .into(),
        entities: rows
            .iter()
            .map(|&(id, kind, line, sym)| ent(name, id, kind, file, line, sym))
            .collect(),
        ..ProviderOutput::default()
    }
}

pub(super) fn run_head(
    head: archlens_types::EngineSnapshot,
    code: Vec<ProviderOutput>,
    dims: Option<&[String]>,
) -> (archlens_engine::graph::Engine, ProviderOutput) {
    let extra = dims.map(|tag_dimensions| ExtraInputs {
        activity: None,
        max_commit_files: 100,
        tables: None,
        llvm_cov: None,
        jest: None,
        tag_dimensions: Some(tag_dimensions),
    });
    let inputs = Inputs {
        history: None,
        measured: None,
        runtime: None,
        changed: None,
        extra: extra.as_ref(),
    };
    let output = (SOURCE.collect)(&Capture {
        head: &head,
        code: &code,
        inputs,
    })
    .unwrap()
    .unwrap();
    let mut all = code;
    all.push(output.clone());
    (crate::engine(&head, all), output)
}

pub(super) fn run(
    snapshot: Snapshot,
    code: Vec<ProviderOutput>,
    dims: Option<&[String]>,
) -> (archlens_engine::graph::Engine, ProviderOutput) {
    run_head(
        to_engine_snapshot(&snapshot, &Default::default()),
        code,
        dims,
    )
}

pub(super) fn tags_of<'a>(output: &'a ProviderOutput, file: &str) -> Vec<&'a Value> {
    output
        .entities
        .iter()
        .filter(|e| e.subkind.as_deref() == Some("code-tag") && e.location.file == file)
        .filter_map(|e| e.attrs.as_ref())
        .collect()
}

pub(super) fn has(rows: &[&Value], dim: &str, val: &str, target: &str) -> bool {
    rows.iter()
        .any(|a| a["dimension"] == dim && a["value"] == val && a["targetKind"] == target)
}

fn ts_fixture() -> (String, ProviderOutput) {
    let src = [
        "// @feature skill-tree",
        "import { foo } from './foo';",
        "",
        "/** Summary.",
        " * @param x number",
        " * @type {number}",
        " * @returns number",
        " */",
        "// @topic [clamping, range]",
        "// @mechanism bounds",
        "@dec({ a: ')' })",
        "export class Clamper {",
        "  // @topic [method-tag]",
        "  run() {",
        "    const s = \"// @topic [fake-str]\";",
        "    const t = `// @topic [fake-tpl]`;",
        "    const r = /\\/\\/ @topic [fake-re]/;",
        "    return s + t + r;",
        "  }",
        "}",
        "",
        "// @topic []",
        "export const bad = 1;",
        "",
        "// @topic [orphan]",
        "",
        "export const afterBlank = 2;",
    ]
    .join("\n");
    let code = provider(
        "typescript",
        "a.ts",
        &[
            ("ts:m:a", "module", 1, "a.ts"),
            ("ts:d:clamper", "declaration", 12, "Clamper"),
            ("ts:mem:run", "member", 14, "run"),
            ("ts:d:bad", "declaration", 23, "bad"),
            ("ts:d:after", "declaration", 27, "afterBlank"),
        ],
    );
    (src, code)
}

#[test]
fn empty_snapshot_returns_none() {
    let head = to_engine_snapshot(&Snapshot::default(), &Default::default());
    let inputs = Inputs {
        history: None,
        measured: None,
        runtime: None,
        changed: None,
        extra: None,
    };
    let capture = Capture {
        head: &head,
        code: &[],
        inputs,
    };
    assert!((SOURCE.collect)(&capture).unwrap().is_none());
}

#[test]
fn typescript_tags_literals_decorators_jsdoc_gaps_and_custom_dimensions() {
    let (ts_src, ts_code) = ts_fixture();
    let dims = vec!["mechanism".to_string()];
    let snap = Snapshot {
        files: [("a.ts".into(), ts_src)].into(),
        ..Snapshot::default()
    };
    let (_, out) = run(snap, vec![ts_code], Some(&dims));
    let rows = tags_of(&out, "a.ts");
    assert!(has(&rows, "feature", "skill-tree", "file"));
    assert!(has(&rows, "topic", "clamping", "declaration"));
    assert!(has(&rows, "topic", "range", "declaration"));
    assert!(has(&rows, "mechanism", "bounds", "declaration"));
    assert!(has(&rows, "topic", "method-tag", "member"));
    assert!(has(&rows, "topic", "orphan", "unattached"));
    for fake in ["fake-str", "fake-tpl", "fake-re"] {
        assert!(
            !rows.iter().any(|a| a["value"] == fake),
            "unexpected {fake}"
        );
    }
    let clamper = rows.iter().find(|a| a["value"] == "clamping").unwrap();
    assert_eq!(clamper["joinKey"], json!("ts:d:clamper"));
    assert_eq!(clamper["exported"], json!(true));
    assert_eq!(clamper["symbol"], json!("Clamper"));
    let orphan = rows.iter().find(|a| a["value"] == "orphan").unwrap();
    assert!(orphan.get("joinKey").is_none());
    let has_gap = |kind: &str, at: &str| {
        out.limits
            .iter()
            .any(|l| l.detail.contains(kind) && l.detail.contains(at))
    };
    assert!(has_gap("Malformed", "a.ts:22") && has_gap("Unattached", "a.ts:25"));
}

#[test]
fn typescript_template_expression_and_engine_query_attach_joins() {
    let tpl = "const x = `${ /* @topic [nested] */ 1 }`;\n";
    let lexed = lex::lex_file("tpl.ts", tpl).unwrap();
    let allowed = parse::allowed_dimensions(None);
    let parsed: Vec<_> = lexed
        .blocks
        .iter()
        .flat_map(|b| parse::parse_block(b, lexed.language, &allowed).tags)
        .collect();
    assert!(
        parsed
            .iter()
            .any(|t| t.dimension == "topic" && t.value == "nested")
    );

    let (ts_src, ts_code) = ts_fixture();
    let dims = vec!["mechanism".to_string()];
    let snap = Snapshot {
        files: [("a.ts".into(), ts_src)].into(),
        ..Snapshot::default()
    };
    let (engine, _) = run(snap, vec![ts_code], Some(&dims));
    let sym_q = json!([
        ["declarations"],
        ["attach", {"kind": "code-tags-by-symbol", "as": "tags"}],
        ["where", {"attrs": {"tags.language": "typescript"}}]
    ]);
    let by_sym = engine.query_all(&sym_q).unwrap();
    let sym = by_sym
        .items
        .iter()
        .find(|i| i.id == "ts:d:clamper")
        .unwrap()
        .attrs
        .as_ref()
        .unwrap();
    assert_eq!(sym["tags.topics"], json!(["clamping", "range"]));
    assert_eq!(sym["tags.mechanism"], json!(["bounds"]));
    assert_eq!(sym["tags.tagCount"], json!(3));

    let file_q = json!([
        ["files", "a.ts"],
        ["attach", {"kind": "code-tags-by-file", "as": "tags"}]
    ]);
    let file_attrs = engine.query_all(&file_q).unwrap().items[0]
        .attrs
        .clone()
        .unwrap();
    assert_eq!(file_attrs["tags.fileFeatures"], json!(["skill-tree"]));
    assert_eq!(file_attrs["tags.features"], json!(["skill-tree"]));
    assert_eq!(file_attrs["tags.taggedDeclarations"], json!(2));
    assert_eq!(file_attrs["tags.mechanism"], json!(["bounds"]));
}

#[test]
fn rust_doc_inner_attr_raw_string_and_nested_comments() {
    let rs_src = [
        "//! @feature engine-core",
        "",
        "/// @topic [math]",
        "#[inline]",
        "pub fn add(a: i32, b: i32) -> i32 {",
        "    let _s = r#\"// @topic [fake-raw]\"#;",
        "    a + b",
        "}",
        "",
        "/* outer /* inner */",
        " * @topic [nested-rs]",
        " */",
        "pub fn nested() {}",
    ]
    .join("\n");
    let rs_code = provider(
        "rust",
        "lib.rs",
        &[
            ("rs:m:lib", "module", 1, "lib.rs"),
            ("rs:d:add", "declaration", 5, "add"),
            ("rs:d:nested", "declaration", 13, "nested"),
        ],
    );
    let snap = Snapshot {
        files: [("lib.rs".into(), rs_src)].into(),
        ..Snapshot::default()
    };
    let (_, out) = run(snap, vec![rs_code], None);
    let rows = tags_of(&out, "lib.rs");
    assert!(has(&rows, "feature", "engine-core", "file"));
    assert!(has(&rows, "topic", "math", "declaration"));
    assert!(has(&rows, "topic", "nested-rs", "declaration"));
    assert!(!rows.iter().any(|a| a["value"] == "fake-raw"));
    let add = rows.iter().find(|a| a["value"] == "math").unwrap();
    let nested = rows.iter().find(|a| a["value"] == "nested-rs").unwrap();
    assert_eq!(add["joinKey"], "rs:d:add");
    assert_eq!(nested["joinKey"], "rs:d:nested");
}

#[test]
fn wgsl_attributes_nested_comments_and_ignored_annotations() {
    let wgsl_src = [
        "// @topic [gpu]",
        "// @group(0) @binding(0)",
        "@vertex",
        "@fragment",
        "fn fs_main() {}",
        "",
        "/* outer /* inner */",
        " * @topic [nested-wgsl]",
        " */",
        "@compute",
        "@workgroup_size(8, 8)",
        "fn cs_main() {}",
    ]
    .join("\n");
    let wgsl_code = provider(
        "wgsl",
        "shader.wgsl",
        &[
            ("wgsl:m:s", "module", 1, "shader.wgsl"),
            ("wgsl:d:fs", "declaration", 5, "fs_main"),
            ("wgsl:d:cs", "declaration", 12, "cs_main"),
        ],
    );
    let snap = Snapshot {
        files: [("shader.wgsl".into(), wgsl_src)].into(),
        ..Snapshot::default()
    };
    let (_, out) = run(snap, vec![wgsl_code], None);
    let rows = tags_of(&out, "shader.wgsl");
    assert!(has(&rows, "topic", "gpu", "declaration"));
    assert!(has(&rows, "topic", "nested-wgsl", "declaration"));
    assert_eq!(rows.len(), 2, "{rows:?}");
    assert!(out.limits.is_empty(), "{:?}", out.limits);
}

#[test]
fn uncaptured_sources_and_missing_providers_emit_gaps() {
    let snap = Snapshot {
        files: [("only.wgsl".into(), "// @topic [gpu]\nfn f() {}\n".into())].into(),
        ..Snapshot::default()
    };
    let mut head = to_engine_snapshot(&snap, &Default::default());
    head.uncaptured.extend([
        UncapturedEntry {
            path: "skipped.ts".into(),
            kind: "file".into(),
            reason: "oversized".into(),
        },
        UncapturedEntry {
            path: "node_modules/x.ts".into(),
            kind: "file".into(),
            reason: "dependency-or-vcs-directory".into(),
        },
    ]);
    let (_, out) = run_head(head, vec![], None);
    assert!(out.limits.iter().any(|l| l.detail.contains("skipped.ts")));
    assert!(!out.limits.iter().any(|l| l.detail.contains("node_modules")));
    assert!(
        out.limits
            .iter()
            .any(|l| l.detail.contains("wgsl declarations were not collected"))
    );
}
