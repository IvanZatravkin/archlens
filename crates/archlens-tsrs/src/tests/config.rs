use super::*;
use archlens_types::{ModuleTargetState, SyntaxKind, TsProgramInput};

fn open_and_resolve(
    extra: &[(&str, &str)],
    tsconfig: &str,
    entry_src: &str,
) -> (Vec<Option<String>>, Option<String>, Vec<String>) {
    let mut entries = vec![
        ("tsconfig.json", tsconfig),
        ("src/one/foox.ts", "export const w = 1;"),
        ("src/two/foo.ts", "export const w = 2;"),
        ("src/entry.ts", entry_src),
    ];
    entries.extend_from_slice(extra);
    let input = TsProgramInput {
        files: map(&entries),
        links: BTreeMap::new(),
        uncaptured: Vec::new(),
        omitted: Vec::new(),
        inventory: Vec::new(),
        tsconfig: Some("tsconfig.json".to_string()),
        review: true,
        require_valid_config: false,
        source_roots: None,
        base_url_override: None,
    };
    let prog = TsProgram::open(&input).unwrap();
    let resolved = prog.with_session(|s| {
        let entry = s.file_for_path("src/entry.ts").unwrap();
        let imports: Vec<_> = s
            .ast()
            .collect_preorder(entry)
            .into_iter()
            .filter(|&n| s.read().node_kind(n) == SyntaxKind::ImportDeclaration)
            .collect();
        let mut files = Vec::with_capacity(imports.len());
        for imp in imports {
            let lit = s.ast().node_import_export_specifier(imp).unwrap();
            files.push(s.resolution_of(lit).file);
        }
        files
    });
    (
        resolved,
        prog.config_error().map(str::to_string),
        prog.all_diagnostics(),
    )
}

fn resolve_entry(tsconfig: &str) -> (Option<String>, Option<String>, Vec<String>) {
    let (mut resolved, err, diags) = open_and_resolve(
        &[],
        tsconfig,
        r#"import { w } from "a/foox"; export const v = w;"#,
    );
    (resolved.pop().flatten(), err, diags)
}

#[test]
fn tsconfig_paths_order_ignores_comments_between_key_colon_and_array() {
    let files = map(&[
        (
            "tsconfig.json",
            r#"{
                    "compilerOptions": {
                        "baseUrl": "src",
                        "paths": {
                            "a/*": /* primary */ ["first/*"],
                            "a/*x": ["second/*"]
                        }
                    }
                }"#,
        ),
        ("src/first/foox.ts", "export const which = 1;"),
        ("src/second/foo.ts", "export const which = 2;"),
        (
            "src/entry.ts",
            r#"import { which } from "a/foox"; export const v = which;"#,
        ),
    ]);
    let prog = open_from_files(files, Some("tsconfig.json".to_string())).unwrap();
    prog.with_session(|s| {
        let entry = s.file_for_path("src/entry.ts").unwrap();
        let imp = s
            .ast()
            .collect_preorder(entry)
            .into_iter()
            .find(|&n| s.read().node_kind(n) == SyntaxKind::ImportDeclaration)
            .unwrap();
        let lit = s.ast().node_import_export_specifier(imp).unwrap();
        let target = s.resolution_of(lit);
        assert_eq!(target.state, ModuleTargetState::Internal);
        assert_eq!(target.file.as_deref(), Some("src/first/foox.ts"));
    });
}

#[test]
fn tsconfig_jsonc_handles_line_terminators_js_whitespace_and_syntax_errors() {
    // Valid JSONC edge cases must keep resolving with no config error.
    for (label, cfg) in [
        (
            "CR comment terminator",
            "{\r// c\r\"compilerOptions\":{\"baseUrl\":\"src\",\"paths\":{\"a/*\":[\"one/*\"],\"a/*x\":[\"two/*\"]}}}",
        ),
        (
            "U+2028 comment terminator",
            "{\u{2028}// c\u{2028}\"compilerOptions\":{\"baseUrl\":\"src\",\"paths\":{\"a/*\":[\"one/*\"],\"a/*x\":[\"two/*\"]}}}",
        ),
        (
            "NBSP and vertical tab",
            "{\u{a0}\x0b\"compilerOptions\":{\"baseUrl\":\"src\",\u{a0}\"paths\":{\"a/*\":[\"one/*\"],\"a/*x\":[\"two/*\"]}}}",
        ),
        (
            "literal tab in string",
            "{\"note\":\"a\tb\",\"compilerOptions\":{\"baseUrl\":\"src\",\"paths\":{\"a/*\":[\"one/*\"],\"a/*x\":[\"two/*\"]}}}",
        ),
        (
            "trailing commas",
            "{\"compilerOptions\":{\"baseUrl\":\"src\",\"paths\":{\"a/*\":[\"one/*\",],\"a/*x\":[\"two/*\"],},},}",
        ),
        (
            "leading BOM",
            "\u{feff}{\"compilerOptions\":{\"baseUrl\":\"src\",\"paths\":{\"a/*\":[\"one/*\"],\"a/*x\":[\"two/*\"]}}}",
        ),
    ] {
        let (file, err, diags) = resolve_entry(cfg);
        assert_eq!(file.as_deref(), Some("src/one/foox.ts"), "{label}");
        assert_eq!(err, None, "{label} must not report config_error");
        assert!(diags.is_empty(), "{label} unexpected diags: {diags:?}");
    }

    // Syntax errors in the main config leave imports unresolved and report the TS error code.
    for (label, cfg, code) in [
        (
            "missing comma",
            r#"{"x":1 "compilerOptions":{"baseUrl":"src","paths":{"a/*":["one/*"]}}}"#,
            "TS1005:",
        ),
        (
            "missing closing brace",
            r#"{"compilerOptions":{"baseUrl":"src","paths":{"a/*":["one/*"]}}"#,
            "TS1005:",
        ),
        (
            "extra closing brace",
            r#"{"compilerOptions":{"baseUrl":"src","paths":{"a/*":["one/*"]}}}}"#,
            "TS1012:",
        ),
        (
            "single quotes",
            "{'compilerOptions':{'baseUrl':'src','paths':{'a/*':['one/*']}}}",
            "TS1327:",
        ),
        (
            "unquoted key",
            r#"{compilerOptions:{"baseUrl":"src","paths":{"a/*":["one/*"]}}}"#,
            "TS1327:",
        ),
        (
            "unclosed comment",
            r#"/* hi {"compilerOptions":{"baseUrl":"src","paths":{"a/*":["one/*"]}}}"#,
            "TS1010:",
        ),
    ] {
        let (file, err, diags) = resolve_entry(cfg);
        assert_eq!(file, None, "{label} must ignore broken main config");
        assert!(
            err.as_deref().is_some_and(|e| e.starts_with(code)),
            "{label}: got {err:?}"
        );
        assert!(
            diags.iter().any(|d| d.starts_with(code)),
            "{label}: got {diags:?}"
        );
    }

    // Really broken file returns an error without panicking.
    let (file, err, diags) = resolve_entry("{{{{ not valid jsonc at all");
    assert_eq!(file, None);
    assert!(err.is_some());
    assert!(!diags.is_empty());

    // Broken `extends` target matches TS7: `paths` are ignored and TS1005 is reported, while
    // `config_error` stays None and `pathOrigins` still recovers `baseUrl`.
    let (resolved, err, diags) = open_and_resolve(
        &[(
            "base.json",
            r#"{"x":1 "compilerOptions":{"baseUrl":"src","paths":{"a/*":["one/*"]}}}"#,
        )],
        r#"{"extends":"./base.json"}"#,
        r#"import { w } from "a/foox"; import { w as y } from "one/foox"; export const v = w + y;"#,
    );
    assert_eq!(resolved, vec![None, Some("src/one/foox.ts".to_string())]);
    assert_eq!(err, None);
    assert!(
        diags.iter().any(|d| d.starts_with("TS1005:")),
        "got {diags:?}"
    );
}

#[test]
fn tsconfig_string_paths_entry_resolves_as_local_missing() {
    let files = map(&[
        (
            "tsconfig.json",
            r#"{"compilerOptions":{"paths":{"a/*":"one/*"}}}"#,
        ),
        ("main.ts", "import { x } from 'a/foo';\nexport { x };\n"),
    ]);
    let prog = open_from_files(files, Some("tsconfig.json".to_string())).unwrap();
    prog.with_session(|s| {
        let file = s.file_for_path("main.ts").unwrap();
        let import = s
            .ast()
            .collect_preorder(file)
            .into_iter()
            .find(|&n| s.read().node_kind(n) == SyntaxKind::StringLiteral)
            .unwrap();
        let target = s.resolution_of(import);
        assert_eq!(target.state, ModuleTargetState::LocalMissing);
        assert_eq!(target.reason.as_deref(), Some("tsconfig paths: a/*"));
    });
}
