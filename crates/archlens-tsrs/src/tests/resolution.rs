use super::*;
use archlens_types::{ModuleTargetState, SyntaxKind};

#[test]
fn rootless_default_vs_explicit_project_and_workspace_resolution() {
    let files = map(&[
        (
            "package.json",
            r#"{"name":"root","workspaces":["packages/*"]}"#,
        ),
        (
            "packages/nested/tsconfig.json",
            r#"{"compilerOptions":{"strict":true,"paths":{"@nested/*":["./src/*"]}}}"#,
        ),
        (
            "packages/nested/package.json",
            r#"{"name":"@scope/nested","main":"src/index.ts"}"#,
        ),
        (
            "packages/nested/src/util.ts",
            r#"export function helper(n: number): number { return n + 1; }"#,
        ),
        (
            "packages/nested/src/index.ts",
            r#"import { helper } from "@nested/util"; export const val = helper(41);"#,
        ),
        (
            "apps/web/index.ts",
            r#"import { val } from "@scope/nested"; export const total = val;"#,
        ),
    ]);

    // Rootless default: no root tsconfig.json -> options-only project, workspace resolution works,
    // nested tsconfig path alias `@nested/util` is NOT active.
    let rootless = open_from_files(files.clone(), None).unwrap();
    assert!(rootless.configured_files().is_empty());
    rootless.with_session(|s| {
        let web = s.file_for_path("apps/web/index.ts").unwrap();
        let nodes = s.ast().collect_preorder(web);
        let imp = nodes
            .into_iter()
            .find(|&n| s.read().node_kind(n) == SyntaxKind::ImportDeclaration)
            .unwrap();
        let lit = s.ast().node_import_export_specifier(imp).unwrap();
        let target = s.resolution_of(lit);
        assert_eq!(target.state, ModuleTargetState::Internal);
        assert_eq!(target.file.as_deref(), Some("packages/nested/src/index.ts"));
    });

    // Explicit --project packages/nested/tsconfig.json -> `@nested/util` resolves!
    let nested = open_from_files(files, Some("packages/nested/tsconfig.json".to_string())).unwrap();
    assert!(!nested.configured_files().is_empty());
    nested.with_session(|s| {
        let idx = s.file_for_path("packages/nested/src/index.ts").unwrap();
        let nodes = s.ast().collect_preorder(idx);
        let imp = nodes
            .into_iter()
            .find(|&n| s.read().node_kind(n) == SyntaxKind::ImportDeclaration)
            .unwrap();
        let lit = s.ast().node_import_export_specifier(imp).unwrap();
        let target = s.resolution_of(lit);
        assert_eq!(target.state, ModuleTargetState::Internal);
        assert_eq!(target.file.as_deref(), Some("packages/nested/src/util.ts"));
    });
}

#[test]
fn hash_imports_and_missing_extends_diagnostic() {
    // Accepted difference: `#/*` alias resolves to an existing non-code asset where TS7 fails.
    let alias_prog = open_from_files(
        map(&[
            ("package.json", r#"{"name":"x"}"#),
            (
                "tsconfig.json",
                r##"{"compilerOptions":{"paths":{"#/*":["./src/*"]}}}"##,
            ),
            ("src/style.css", "a{}"),
            ("src/main.ts", r#"import '#/style.css';"#),
        ]),
        Some("tsconfig.json".to_string()),
    )
    .unwrap();
    alias_prog.with_session(|s| {
        let fid = s.file_for_path("src/main.ts").unwrap();
        let lit = s
            .ast()
            .collect_preorder(fid)
            .into_iter()
            .find(|&n| s.read().node_kind(n) == SyntaxKind::StringLiteral)
            .unwrap();
        let target = s.resolution_of(lit);
        assert_eq!(target.state, ModuleTargetState::Internal);
        assert_eq!(target.file.as_deref(), Some("src/style.css"));
    });

    // Unmapped `#` imports use TS's reason and nearest package.json candidate folder.
    let miss_prog = open_from_files(
        map(&[
            ("package.json", r#"{"workspaces":["p/*"]}"#),
            (
                "p/a/package.json",
                r##"{"name":"a","imports":{"#u":"./src/u.ts"}}"##,
            ),
            ("p/a/src/u.ts", "export const u = 1;\n"),
            ("p/a/src/m.ts", r#"import { z } from '#z';"#),
            ("src/app.ts", r#"import { useX } from '#imports';"#),
        ]),
        None,
    )
    .unwrap();
    miss_prog.with_session(|s| {
        for (file, spec, cand) in [
            ("src/app.ts", "#imports", ""),
            ("p/a/src/m.ts", "#z", "p/a"),
        ] {
            let fid = s.file_for_path(file).unwrap();
            let lit = s
                .ast()
                .collect_preorder(fid)
                .into_iter()
                .find(|&n| s.read().node_kind(n) == SyntaxKind::StringLiteral)
                .unwrap();
            let target = s.resolution_of(lit);
            assert_eq!(target.state, ModuleTargetState::LocalMissing, "{spec}");
            assert_eq!(
                target.reason.as_deref(),
                Some(
                    format!("captured package does not resolve {spec} in the requested mode")
                        .as_str()
                ),
                "{spec}"
            );
            assert_eq!(target.candidates, Some(vec![cand.to_string()]), "{spec}");
        }
    });

    // Missing `extends` file uses `/__snapshot__/` instead of internal `/capture/`.
    let ext_prog = open_from_files(
        map(&[
            ("tsconfig.json", r#"{"extends":"./nope.json"}"#),
            ("a.ts", "export const a = 1;\n"),
        ]),
        Some("tsconfig.json".to_string()),
    )
    .unwrap();
    let diags = ext_prog.all_diagnostics();
    assert!(
        diags.iter().any(|d| d.contains("/__snapshot__/nope.json")),
        "expected /__snapshot__/nope.json, got {diags:?}"
    );
    assert!(
        diags.iter().all(|d| !d.contains("/capture/")),
        "leaked /capture/: {diags:?}"
    );
}
