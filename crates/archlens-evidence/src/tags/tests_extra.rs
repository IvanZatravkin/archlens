//! Regression tests for JSX text, control-condition regexes, block comments, doc splits,
//! Rust `mod;` headers, provider parse limits, missing module joins, and reserved dimensions.

use archlens_types::graph::ProviderOutput;
use archlens_types::{EngineLimit, EngineLocation, Snapshot};
use serde_json::json;

use super::lex;
use super::tests::{ent, has, provider, run, tags_of};

fn run_files<S: Into<String>>(
    files: impl IntoIterator<Item = (&'static str, S)>,
    code: Vec<ProviderOutput>,
    dims: Option<&[String]>,
) -> ProviderOutput {
    let snap = Snapshot {
        files: files
            .into_iter()
            .map(|(k, v)| (k.into(), v.into()))
            .collect(),
        ..Snapshot::default()
    };
    run(snap, code, dims).1
}

#[test]
fn tsx_ignores_comment_like_text_and_parses_jsx_expression_comments() {
    let src = [
        "export function View() {",
        "  return (",
        "    <pre>",
        "// @feature fake",
        "/* @topic fake-block */",
        "{/* @topic [real] */}",
        "    </pre>",
        "  );",
        "}",
    ]
    .join("\n");
    let code = provider(
        "typescript",
        "view.tsx",
        &[
            ("ts:m:view", "module", 1, "view.tsx"),
            ("ts:d:view", "declaration", 1, "View"),
        ],
    );
    let out = run_files([("view.tsx", src)], vec![code], None);
    let rows = tags_of(&out, "view.tsx");
    assert!(!rows.iter().any(|a| a["value"] == "fake"));
    assert!(!rows.iter().any(|a| a["value"] == "fake-block"));
    assert!(
        rows.iter()
            .any(|a| a["dimension"] == "topic" && a["value"] == "real")
    );

    let only_text = "export const V = () => <pre>\n// @feature fake\n</pre>;\n";
    let out2 = run_files([("only.tsx", only_text)], vec![], None);
    assert!(tags_of(&out2, "only.tsx").is_empty());
}

#[test]
fn regex_after_control_condition_does_not_swallow_following_tag() {
    let src = [
        "if (ok) /[/*]/.test(s)",
        "// @topic [real]",
        "export function afterRegex() {}",
    ]
    .join("\n");
    let code = provider(
        "typescript",
        "re.ts",
        &[
            ("ts:m:re", "module", 1, "re.ts"),
            ("ts:d:after", "declaration", 3, "afterRegex"),
        ],
    );
    let out = run_files([("re.ts", src)], vec![code], None);
    let rows = tags_of(&out, "re.ts");
    assert!(has(&rows, "topic", "real", "declaration"));
    let real = rows.iter().find(|a| a["value"] == "real").unwrap();
    assert_eq!(real["joinKey"], json!("ts:d:after"));
}

#[test]
fn inline_block_comment_attaches_to_same_line_or_gaps_without_falling_through() {
    let src = [
        "/* @topic [a] */ export function first() {}",
        "export function second() {}",
        "/* @topic [orphan] */ const stmt = 1;",
        "export function third() {}",
    ]
    .join("\n");
    let mut first = ent(
        "typescript",
        "ts:d:first",
        "declaration",
        "b.ts",
        1,
        "first",
    );
    first.location.column = 18;
    let second = ent(
        "typescript",
        "ts:d:second",
        "declaration",
        "b.ts",
        2,
        "second",
    );
    let third = ent(
        "typescript",
        "ts:d:third",
        "declaration",
        "b.ts",
        4,
        "third",
    );
    let mut code = provider("typescript", "b.ts", &[("ts:m:b", "module", 1, "b.ts")]);
    code.entities.extend([first, second, third]);
    let out = run_files([("b.ts", src)], vec![code], None);
    let rows = tags_of(&out, "b.ts");
    let a = rows.iter().find(|r| r["value"] == "a").unwrap();
    assert_eq!(a["joinKey"], json!("ts:d:first"));
    let orphan = rows.iter().find(|r| r["value"] == "orphan").unwrap();
    assert_eq!(orphan["targetKind"], json!("unattached"));
    assert!(orphan.get("joinKey").is_none());
    assert!(out.limits.iter().any(|l| l.detail.contains("b.ts:3")));
}

#[test]
fn rust_inner_doc_is_separated_from_outer_doc_and_mod_header_is_file_level() {
    let item_src = ["//! crate doc", "/// @topic [fn-tag]", "pub fn item() {}"].join("\n");
    let mod_src = ["// @feature [mod-feat]", "mod child;"].join("\n");
    let mut rs = provider(
        "rust",
        "lib.rs",
        &[
            ("rs:m:lib", "module", 1, "lib.rs"),
            ("rs:d:item", "declaration", 3, "item"),
        ],
    );
    rs.entities
        .push(ent("rust", "rs:m:m", "module", "m.rs", 1, "m.rs"));
    let out = run_files([("lib.rs", item_src), ("m.rs", mod_src)], vec![rs], None);
    let item_rows = tags_of(&out, "lib.rs");
    assert!(has(&item_rows, "topic", "fn-tag", "declaration"));
    let fn_tag = item_rows.iter().find(|a| a["value"] == "fn-tag").unwrap();
    assert_eq!(fn_tag["joinKey"], json!("rs:d:item"));

    let mod_rows = tags_of(&out, "m.rs");
    assert!(has(&mod_rows, "feature", "mod-feat", "file"));
    let mod_tag = mod_rows.iter().find(|a| a["value"] == "mod-feat").unwrap();
    assert_eq!(mod_tag["joinKey"], json!("rs:m:m"));
}

#[test]
fn rust_inner_block_doc_is_file_level_and_separated_from_outer_doc() {
    let src = [
        "/*! @feature inner-block */",
        "/// @topic [fn-tag]",
        "pub fn item() {}",
    ]
    .join("\n");
    let rs = provider(
        "rust",
        "lib.rs",
        &[
            ("rs:m:lib", "module", 1, "lib.rs"),
            ("rs:d:item", "declaration", 3, "item"),
        ],
    );
    let out = run_files([("lib.rs", src)], vec![rs], None);
    let rows = tags_of(&out, "lib.rs");
    assert!(has(&rows, "feature", "inner-block", "file"));
    assert!(has(&rows, "topic", "fn-tag", "declaration"));
    let file_tag = rows.iter().find(|a| a["value"] == "inner-block").unwrap();
    let fn_tag = rows.iter().find(|a| a["value"] == "fn-tag").unwrap();
    assert_eq!(file_tag["joinKey"], json!("rs:m:lib"));
    assert_eq!(fn_tag["joinKey"], json!("rs:d:item"));
}

#[test]
fn missing_module_join_and_provider_parse_error_emit_gaps() {
    let src = "// @feature orphan-file\n\nexport const x = 1;\n";
    let mut wgsl = provider("wgsl", "bad.wgsl", &[]);
    wgsl.limits.push(EngineLimit {
        provider: "wgsl".into(),
        kind: "parse-error".into(),
        detail: "unexpected token".into(),
        location: Some(EngineLocation {
            file: "bad.wgsl".into(),
            line: 1,
            column: 1,
            end_line: None,
            end_column: None,
        }),
        ..EngineLimit::default()
    });
    let ts_no_mod = provider(
        "typescript",
        "nomod.ts",
        &[("ts:d:x", "declaration", 3, "x")],
    );
    let out = run_files(
        [("nomod.ts", src), ("bad.wgsl", "fn broken( {}\n")],
        vec![wgsl, ts_no_mod],
        None,
    );
    assert!(out.limits.iter().any(
        |l| l.detail.contains("no collected module entity") && l.detail.contains("nomod.ts:1")
    ));
    assert!(
        out.limits
            .iter()
            .any(|l| l.detail.contains("parse-error") && l.detail.contains("bad.wgsl"))
    );
}

#[test]
fn reserved_custom_dimensions_do_not_overwrite_summary_attrs() {
    let src = [
        "// @feature [real-feat]",
        "// @topic [real-topic]",
        "// @topics [evil]",
        "// @features [evil]",
        "// @language [evil]",
        "export function f() {}",
    ]
    .join("\n");
    let code = provider(
        "typescript",
        "res.ts",
        &[
            ("ts:m:res", "module", 1, "res.ts"),
            ("ts:d:f", "declaration", 6, "f"),
        ],
    );
    let dims = vec![
        "topics".to_string(),
        "features".to_string(),
        "language".to_string(),
        "tagCount".to_string(),
    ];
    let out = run_files([("res.ts", src)], vec![code], Some(&dims));
    let sym = out
        .entities
        .iter()
        .find(|e| e.subkind.as_deref() == Some("code-tags-by-symbol"))
        .unwrap()
        .attrs
        .as_ref()
        .unwrap();
    assert_eq!(sym["features"], json!(["real-feat"]));
    assert_eq!(sym["topics"], json!(["real-topic"]));
    assert_eq!(sym["language"], json!("typescript"));
    assert_eq!(
        out.limits
            .iter()
            .filter(|l| l.detail.contains("reserved"))
            .count(),
        4
    );
}

#[test]
fn tsx_generic_function_type_does_not_swallow_following_tag() {
    let src = [
        "type F = <T>(x: T) => T;",
        "// @topic [real]",
        "export function afterGeneric() {}",
    ]
    .join("\n");
    let code = provider(
        "typescript",
        "gen.tsx",
        &[
            ("ts:m:gen", "module", 1, "gen.tsx"),
            ("ts:d:after", "declaration", 3, "afterGeneric"),
        ],
    );
    let out = run_files([("gen.tsx", src)], vec![code], None);
    let rows = tags_of(&out, "gen.tsx");
    assert!(has(&rows, "topic", "real", "declaration"));
    let real = rows.iter().find(|a| a["value"] == "real").unwrap();
    assert_eq!(real["joinKey"], json!("ts:d:after"));
}

#[test]
fn tag_above_method_with_nested_declaration_attaches_to_earlier_member() {
    let src = [
        "class Runner {",
        "  // @topic [run-topic]",
        "  run() { function inner() {} }",
        "}",
    ]
    .join("\n");
    let mut run_member = ent("typescript", "ts:mem:run", "member", "r.ts", 3, "run");
    run_member.location.column = 3;
    let mut inner_decl = ent(
        "typescript",
        "ts:d:inner",
        "declaration",
        "r.ts",
        3,
        "inner",
    );
    inner_decl.location.column = 11;
    let mut code = provider("typescript", "r.ts", &[("ts:m:r", "module", 1, "r.ts")]);
    code.entities.extend([run_member, inner_decl]);
    let out = run_files([("r.ts", src)], vec![code], None);
    let rows = tags_of(&out, "r.ts");
    assert!(has(&rows, "topic", "run-topic", "member"));
    let tag = rows.iter().find(|a| a["value"] == "run-topic").unwrap();
    assert_eq!(tag["joinKey"], json!("ts:mem:run"));
}

#[test]
fn block_comment_followed_only_by_trailing_comment_attaches_below() {
    let mut rs = provider(
        "rust",
        "m.rs",
        &[
            ("rs:m:m", "module", 1, "m.rs"),
            ("rs:d:f", "declaration", 3, "f"),
        ],
    );
    rs.entities.extend([
        ent("rust", "rs:m:n", "module", "n.rs", 1, "n.rs"),
        ent("rust", "rs:d:nf", "declaration", "n.rs", 2, "f"),
    ]);
    let out = run_files(
        [
            (
                "m.rs",
                "mod m {\n/* @topic demo */ /*! docs */\nfn f() {}\n}",
            ),
            ("n.rs", "/* @topic demo */ // note\nfn f() {}"),
        ],
        vec![rs],
        None,
    );
    assert_eq!(tags_of(&out, "m.rs")[0]["joinKey"], json!("rs:d:f"));
    assert_eq!(tags_of(&out, "n.rs")[0]["joinKey"], json!("rs:d:nf"));
}

#[test]
fn ts_cr_and_line_separator_terminate_line_comments() {
    let ls_lex = lex::lex_file("ls.ts", "// note\u{2028}export function f() {}").unwrap();
    assert_eq!(ls_lex.lines, vec!["// note", "export function f() {}"]);
    assert_eq!(ls_lex.blocks[0].spans[0].text, "// note");
    assert_eq!(ls_lex.blocks[0].next_code_line, Some(2));
    let code = provider(
        "typescript",
        "ls.ts",
        &[
            ("ts:m:ls", "module", 1, "ls.ts"),
            ("ts:d:f", "declaration", 2, "f"),
        ],
    );
    let out = run_files(
        [
            ("cr.ts", "// note\rconst x = 1; // @topic real\n"),
            ("ls.ts", "// @topic real\u{2028}export function f() {}\n"),
        ],
        vec![code],
        None,
    );
    let cr_rows = tags_of(&out, "cr.ts");
    assert_eq!(cr_rows.len(), 1);
    assert_eq!(cr_rows[0]["value"], json!("real"));
    assert_eq!(cr_rows[0]["tagLine"], json!(2));
    assert_eq!(tags_of(&out, "ls.ts")[0]["joinKey"], json!("ts:d:f"));
}

#[test]
fn leading_bom_and_rust_shebang_preserve_top_of_file_without_hiding_inner_attr() {
    let mut code = provider("typescript", "b.ts", &[("ts:m:b", "module", 1, "b.ts")]);
    for (id, file) in [
        ("rs:m:b", "b.rs"),
        ("rs:m:s", "s.rs"),
        ("rs:m:a", "a.rs"),
        ("rs:m:c", "c.rs"),
    ] {
        code.entities.push(ent("rust", id, "module", file, 1, file));
    }
    let out = run_files(
        [
            (
                "b.ts",
                "\u{FEFF}// @feature bom-ts\n\nexport const x = 1;\n",
            ),
            ("b.rs", "\u{FEFF}// @feature bom-rs\n\npub fn f() {}\n"),
            (
                "s.rs",
                "#!/usr/bin/env rust-script\n// @feature demo\n\npub fn f() {}\n",
            ),
            (
                "a.rs",
                "#![allow(dead_code)]\n// @feature demo\n\npub fn f() {}\n",
            ),
            (
                "c.rs",
                "#! /* note */ [allow(dead_code)]\n// @feature demo\n\npub fn f() {}\n",
            ),
        ],
        vec![code],
        None,
    );
    for (f, val, kind) in [
        ("b.ts", "bom-ts", "file"),
        ("b.rs", "bom-rs", "file"),
        ("s.rs", "demo", "file"),
        ("a.rs", "demo", "unattached"),
        ("c.rs", "demo", "unattached"),
    ] {
        assert!(has(&tags_of(&out, f), "feature", val, kind), "{f}");
    }
}
