use archlens_tsrs::{TsProgram, TsSession};
use archlens_types::{Config, ResolutionLimit, Snapshot};

use super::{LiveSession, Provider, TypeScriptProvider};
use crate::to_ts_program_input;
use archlens_engine::to_engine_snapshot;

struct Open(TsProgram);

impl LiveSession for Open {
    fn with_session(&self, run: &mut dyn FnMut(&mut TsSession<'_>)) -> Result<(), String> {
        self.0.with_session(|session| run(session));
        Ok(())
    }

    fn resolution_limits(&self) -> Vec<ResolutionLimit> {
        Vec::new()
    }
}

/// Expected values from arch-engine on the same files: one file's imports by kind, a static
/// import before a dynamic one written above it.
#[test]
fn imports_outside_the_universe_come_by_kind() {
    let files = [
        (
            "e.ts",
            "const later = import('./target/x');\nimport './target/y';\n",
        ),
        ("target/x.ts", "export const x = 1;\n"),
        ("target/y.ts", "export const y = 1;\n"),
    ];
    let snapshot = Snapshot {
        files: files.map(|(k, v)| (k.into(), v.into())).into(),
        ..Default::default()
    };
    let engine = to_engine_snapshot(&snapshot, &Config::default());
    let program = TsProgram::open(&to_ts_program_input(&engine, None, true)).unwrap();
    let session = Open(program);
    let output = TypeScriptProvider::new(&session).collect(&engine).unwrap();
    let outside: Vec<Option<&str>> = output
        .limits
        .iter()
        .filter(|l| {
            l.detail
                .contains("outside the typescript provider universe")
        })
        .map(|l| l.target_file.as_deref())
        .collect();
    assert_eq!(outside, [Some("target/y.ts"), Some("target/x.ts")]);
}

#[test]
fn triple_slash_references_come_from_the_compiler_ast() {
    let files = [
        (
            "comment.ts",
            "// note: /* open\n/// <reference path=\"./a.ts\" />\n// close */\nexport const x = 1;\n",
        ),
        (
            "quotes.ts",
            "/// <reference path='a\"b.ts' />\n/// <reference path=\"bad.ts' />\nexport const z = 1;\n",
        ),
        (
            "cr.ts",
            "// line 1\r/// <reference path=\"./cr.ts\" />\nexport const c = 1;\n",
        ),
    ];
    let snapshot = Snapshot {
        files: files
            .iter()
            .map(|(p, t)| ((*p).into(), (*t).into()))
            .collect(),
        ..Default::default()
    };
    let engine = to_engine_snapshot(&snapshot, &Config::default());
    let program = TsProgram::open(&to_ts_program_input(&engine, None, true)).unwrap();
    let session = Open(program);
    let output = TypeScriptProvider::new(&session).collect(&engine).unwrap();
    let refs: Vec<(&str, &str, u32)> = output
        .limits
        .iter()
        .filter(|l| l.detail.starts_with("Triple-slash reference"))
        .filter_map(|l| {
            let loc = l.location.as_ref()?;
            Some((loc.file.as_str(), l.detail.as_str(), loc.line))
        })
        .collect();
    assert_eq!(
        refs,
        [
            (
                "comment.ts",
                "Triple-slash reference './a.ts' was not followed",
                2
            ),
            (
                "cr.ts",
                "Triple-slash reference './cr.ts' was not followed",
                2
            ),
            (
                "quotes.ts",
                "Triple-slash reference 'a\"b.ts' was not followed",
                1
            ),
        ]
    );
}

#[test]
fn amd_dependency_matches_across_lines() {
    let files = [(
        "amd.ts",
        "/// <amd-dependency name=\"x\"\n/// path=\"./y\" />\nexport const a = 1;\n",
    )];
    let snapshot = Snapshot {
        files: files
            .iter()
            .map(|(p, t)| ((*p).into(), (*t).into()))
            .collect(),
        ..Default::default()
    };
    let engine = to_engine_snapshot(&snapshot, &Config::default());
    let program = TsProgram::open(&to_ts_program_input(&engine, None, true)).unwrap();
    let session = Open(program);
    let output = TypeScriptProvider::new(&session).collect(&engine).unwrap();
    let amd: Vec<&str> = output
        .limits
        .iter()
        .filter(|l| l.detail.starts_with("AMD dependency"))
        .map(|l| l.detail.as_str())
        .collect();
    assert_eq!(amd, ["AMD dependency './y' was not followed"]);
}

#[test]
fn module_line_count_matches_rust_semantics_and_omits_missing_source() {
    let files = [
        ("blank.ts", "\n"),
        ("crlf.ts", "const a = 1;\r\nconst b = 2;\r\n"),
        ("empty.ts", ""),
        ("lone_cr.ts", "const a = 1;\rconst b = 2;"),
        ("missing.ts", "export const m = 1;\n"),
        ("one.tsx", "export const View = () => <div />;\n"),
        ("two_no_eol.ts", "const a = 1;\nconst b = 2;"),
        ("u2028.ts", "const s = 'a\u{2028}b';\n"),
    ];
    let snapshot = Snapshot {
        files: files.map(|(p, t)| (p.into(), t.into())).into(),
        ..Default::default()
    };
    let mut engine = to_engine_snapshot(&snapshot, &Config::default());
    let program = TsProgram::open(&to_ts_program_input(&engine, None, true)).unwrap();
    engine.files.remove("missing.ts");
    let session = Open(program);
    let expected = [
        ("blank.ts", Some(1)),
        ("crlf.ts", Some(2)),
        ("empty.ts", Some(0)),
        ("lone_cr.ts", Some(1)),
        ("missing.ts", None),
        ("one.tsx", Some(1)),
        ("two_no_eol.ts", Some(2)),
        ("u2028.ts", Some(1)),
    ];
    for imports_only in [false, true] {
        let provider = TypeScriptProvider::new(&session);
        let mut provider = if imports_only {
            provider.imports_only()
        } else {
            provider
        };
        let output = provider.collect(&engine).unwrap();
        let mut actual: Vec<(String, Option<u64>)> = output
            .entities
            .iter()
            .filter(|e| e.kind == "module")
            .map(|e| {
                let count = e
                    .attrs
                    .as_ref()
                    .and_then(|a| a.get("lineCount"))
                    .and_then(serde_json::Value::as_u64);
                (e.location.file.clone(), count)
            })
            .collect();
        actual.sort_by(|a, b| a.0.cmp(&b.0));
        let actual_refs: Vec<(&str, Option<u64>)> =
            actual.iter().map(|(f, c)| (f.as_str(), *c)).collect();
        assert_eq!(actual_refs, expected, "imports_only={imports_only}");
    }
}

#[test]
fn external_jsx_does_not_run_unless_requested() {
    let page = "\
import { Hint as Tip } from '@acme/ui-kit/v1';
export function Row() {
    return <Tip />;
}
";
    let snapshot = Snapshot {
        files: [
            ("tsconfig.json", r#"{"compilerOptions":{"jsx":"preserve"}}"#),
            (
                "package.json",
                r#"{"dependencies":{"@acme/ui-kit":"1.0.0"}}"#,
            ),
            ("src/row.tsx", page),
        ]
        .map(|(k, v)| (k.into(), v.into()))
        .into(),
        ..Default::default()
    };
    let engine = to_engine_snapshot(&snapshot, &Config::default());
    let program = TsProgram::open(&to_ts_program_input(
        &engine,
        Some("tsconfig.json".into()),
        true,
    ))
    .unwrap();
    let session = Open(program);
    let output = TypeScriptProvider::new(&session).collect(&engine).unwrap();
    let jsx_edges: Vec<_> = output
        .relations
        .iter()
        .filter(|r| r.kind == "jsx")
        .collect();
    assert_eq!(jsx_edges.len(), 1);
    assert_ne!(
        jsx_edges[0].external,
        Some(true),
        "default collect() must not run external_jsx_from_imports"
    );
}

#[test]
fn external_jsx_propagates_from_imports_without_node_modules() {
    let page = "\
import { Hint as Tip } from '@acme/ui-kit/v1';
import DefaultBadge from '@acme/badge';
import * as Widgets from '@acme/widgets';
import { Missing } from '@local/missing';
export function Row() {
    return <><Tip /><DefaultBadge /><Widgets.Pill /><Missing /></>;
}
";
    let snapshot = Snapshot {
        files: [
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"jsx":"preserve","paths":{"@local/*":["./packages/*"]}}}"#,
            ),
            (
                "package.json",
                r#"{"dependencies":{"@acme/ui-kit":"1.0.0","@acme/badge":"1.0.0","@acme/widgets":"1.0.0"}}"#,
            ),
            ("src/row.tsx", page),
        ]
        .map(|(k, v)| (k.into(), v.into()))
        .into(),
        ..Default::default()
    };
    let engine = to_engine_snapshot(&snapshot, &Config::default());
    let program = TsProgram::open(&to_ts_program_input(
        &engine,
        Some("tsconfig.json".into()),
        true,
    ))
    .unwrap();
    let session = Open(program);
    let output = TypeScriptProvider::new(&session)
        .collect_with_values(
            &engine,
            &[archlens_types::graph::ValueRequest {
                query: archlens_types::graph::ValueQuery::ExternalJsx,
                globs: None,
            }],
        )
        .unwrap();
    let sites: std::collections::HashMap<&str, Option<&str>> = output
        .entities
        .iter()
        .filter(|e| e.kind == "site" && e.subkind.as_deref() == Some("jsx"))
        .map(|e| (e.id.as_str(), e.text.as_deref()))
        .collect();
    let mut rows: Vec<_> = output
        .relations
        .iter()
        .filter(|r| r.kind == "jsx")
        .map(|r| {
            let attrs = r.attrs.as_ref().and_then(serde_json::Value::as_object);
            let get = |k| {
                attrs
                    .and_then(|a| a.get(k))
                    .and_then(serde_json::Value::as_str)
            };
            (
                sites.get(r.from.as_str()).copied().flatten(),
                r.external,
                r.resolved,
                get("targetName"),
                get("specifier"),
                get("packageName"),
            )
        })
        .collect();
    rows.sort_by_key(|row| row.0);
    assert_eq!(
        rows,
        [
            (
                Some("DefaultBadge"),
                Some(true),
                false,
                Some("DefaultBadge"),
                Some("@acme/badge"),
                Some("@acme/badge"),
            ),
            (Some("Missing"), None, false, Some("Missing"), None, None,),
            (
                Some("Tip"),
                Some(true),
                false,
                Some("Hint"),
                Some("@acme/ui-kit/v1"),
                Some("@acme/ui-kit"),
            ),
            (
                Some("Widgets.Pill"),
                Some(true),
                false,
                Some("Pill"),
                Some("@acme/widgets"),
                Some("@acme/widgets"),
            ),
        ]
    );
}

mod imports_only;
