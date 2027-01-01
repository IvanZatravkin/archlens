//! Which files are analysed and what each import leads to. Expected values are TypeScript's answers
//! on the same files.

use std::collections::BTreeMap;

use archlens_engine::snapshot::{resolve_snapshot_tsconfig, to_engine_snapshot};
use archlens_lang_ts::graph::typescript::{LiveSession, TypeScriptProvider};
use archlens_lang_ts::{collect_typescript_evidence, to_ts_program_input};
use archlens_tsrs::{TsProgram, TsSession};
use archlens_types::graph::Provider;
use archlens_types::{
    Config, EngineSnapshot, ModuleTargetState, ResolutionLimit, Snapshot,
    TypeScriptCollectionOutput,
};

struct Open(TsProgram);

impl LiveSession for Open {
    fn with_session(&self, run: &mut dyn FnMut(&mut TsSession<'_>)) -> Result<(), String> {
        self.0.with_session(run);
        Ok(())
    }

    fn resolution_limits(&self) -> Vec<ResolutionLimit> {
        self.0.resolution_limits()
    }
}

fn open(files: &[(&str, &str)], config: &Config) -> (EngineSnapshot, TsProgram) {
    let files: BTreeMap<String, String> = files
        .iter()
        .map(|(path, text)| (path.to_string(), text.to_string()))
        .collect();
    let snapshot = Snapshot {
        files,
        ..Default::default()
    };
    let engine = to_engine_snapshot(&snapshot, config);
    let (tsconfig, _) = resolve_snapshot_tsconfig(&engine, config);
    let program = TsProgram::open(&to_ts_program_input(&engine, tsconfig, true)).unwrap();
    (engine, program)
}

fn evidence(files: &[(&str, &str)], config: &Config) -> TypeScriptCollectionOutput {
    let (engine, program) = open(files, config);
    program.with_session(|session| {
        collect_typescript_evidence(session, &engine, Vec::new(), None, Vec::new()).unwrap()
    })
}

/// Each import as `specifier -> file`, or `specifier -> state` where no file is linked.
fn links_with(files: &[(&str, &str)], config: &Config) -> Vec<String> {
    evidence(files, config)
        .evidence
        .module_sites
        .into_iter()
        .map(|site| {
            let to = match (site.target.state, site.target.file) {
                (ModuleTargetState::Internal, Some(file)) => file,
                (state, Some(file)) => format!("{state:?} {file}"),
                (state, None) => format!("{state:?}"),
            };
            format!("{} -> {to}", site.specifier.unwrap_or_default())
        })
        .collect()
}

fn links(files: &[(&str, &str)]) -> Vec<String> {
    links_with(files, &Config::default())
}

/// The files of the `parse-error` limits.
fn unreadable(files: &[(&str, &str)]) -> Vec<String> {
    let (engine, program) = open(files, &Config::default());
    let session = Open(program);
    let output = TypeScriptProvider::new(&session).collect(&engine).unwrap();
    output
        .limits
        .into_iter()
        .filter(|limit| limit.kind == "parse-error")
        .filter_map(|limit| limit.target_file)
        .collect()
}

const LIB: (&str, &str) = (
    "packages/lib/package.json",
    r#"{"name":"@x/lib","exports":"./index.ts"}"#,
);
const LIB_SOURCE: (&str, &str) = ("packages/lib/index.ts", "export const a = 1;");
const WORKSPACE: (&str, &str) = ("package.json", r#"{"workspaces":["packages/*"]}"#);
const USES_LIB: (&str, &str) = ("main.ts", "import '@x/lib';");

#[test]
fn only_root_output_folders_and_upper_case_extensions_are_left_out() {
    let output = evidence(
        &[
            ("src/target/aim.ts", "export function aim() {}"),
            ("target/built.ts", "export const x = 1;"),
            ("A.TS", "export const a = 1;"),
        ],
        &Config::default(),
    );
    let modules: Vec<String> = output
        .evidence
        .modules
        .into_iter()
        .map(|m| m.file)
        .collect();
    assert_eq!(modules, ["src/target/aim.ts"]);
}

#[test]
fn imported_shader_and_text_files_are_linked() {
    let main = "import a from './flow.wgsl?raw'; import b from './a.wesl'; \
                import c from './notes.md'; import d from './lib.rs'; import e from './Cargo.lock';";
    let found = links(&[
        ("main.ts", main),
        ("flow.wgsl", ""),
        ("a.wesl", ""),
        ("notes.md", ""),
        ("lib.rs", ""),
        ("Cargo.lock", ""),
    ]);
    assert_eq!(
        found,
        [
            "./flow.wgsl?raw -> flow.wgsl",
            "./a.wesl -> a.wesl",
            "./notes.md -> notes.md",
            "./lib.rs -> lib.rs",
            "./Cargo.lock -> Cargo.lock",
        ]
    );
}

#[test]
fn require_in_typescript_resolves_like_an_import() {
    let found = links(&[
        WORKSPACE,
        (
            "packages/lib/package.json",
            r#"{"name":"@x/lib","main":"src/index.ts"}"#,
        ),
        ("packages/lib/src/index.ts", "export const a = 1;"),
        ("sub/package.json", r#"{"main":"src/main.js"}"#),
        ("sub/src/main.js", "exports.b = 2;"),
        (
            "main.ts",
            "const lib = require('@x/lib'); const sub = require('./sub'); export {};",
        ),
    ]);
    assert_eq!(
        found,
        [
            "@x/lib -> packages/lib/src/index.ts",
            "./sub -> sub/src/main.js"
        ]
    );
}

#[test]
fn every_form_reaches_a_nodenext_workspace_package() {
    let base = r#"{"compilerOptions":{"module":"NodeNext","moduleResolution":"NodeNext"}}"#;
    let found = links(&[
        (
            "package.json",
            r#"{"type":"module","workspaces":["packages/*"]}"#,
        ),
        ("base.json", base),
        ("tsconfig.json", r#"{"extends":"./base.json"}"#),
        (
            "packages/calc/package.json",
            r#"{"name":"@local/calc","type":"module","exports":{".":{"types":"./out/index.d.ts","import":"./out/index.js"}}}"#,
        ),
        (
            "packages/calc/tsconfig.json",
            r#"{"extends":"../../base.json","compilerOptions":{"rootDir":"src","outDir":"out"}}"#,
        ),
        ("packages/calc/src/index.ts", "export const calc = 1;"),
        (
            "app.ts",
            r#"import {calc} from "@local/calc"; const lazy=import("@local/calc"); const loaded=require("@local/calc");"#,
        ),
    ]);
    assert_eq!(found, ["@local/calc -> packages/calc/src/index.ts"; 3]);
}

#[test]
fn an_unreadable_workspace_file_leaves_members_unknown_and_is_reported() {
    let files = [
        WORKSPACE,
        (
            "pnpm-workspace.yaml",
            r#"packages: ["packages/*", "!${X}"]"#,
        ),
        LIB,
        LIB_SOURCE,
        USES_LIB,
    ];
    assert_eq!(links(&files), ["@x/lib -> Unclassified"]);
    assert_eq!(unreadable(&files), ["pnpm-workspace.yaml"]);

    let bad_member = [
        WORKSPACE,
        LIB,
        LIB_SOURCE,
        ("packages/bad/package.json", "{"),
        USES_LIB,
    ];
    assert_eq!(links(&bad_member), ["@x/lib -> packages/lib/index.ts"]);
    assert_eq!(unreadable(&bad_member), ["packages/bad/package.json"]);
}

#[test]
fn a_byte_order_mark_and_non_ascii_paths_keep_the_config() {
    let found = links(&[
        (
            "package.json",
            "\u{feff}{\"dependencies\":{\"react\":\"1\"}}",
        ),
        (
            "tsconfig.json",
            "\u{feff}{\"compilerOptions\":{\"baseUrl\":\"./исходники\"}}",
        ),
        ("исходники/lib/a.ts", "export const a = 1;"),
        ("main.ts", "import 'lib/a'; import 'react';"),
    ]);
    assert_eq!(found, ["lib/a -> исходники/lib/a.ts", "react -> External"]);
    // the workspace list is read with the mark, and TypeScript's JSON reader refuses it
    let marked = [
        ("package.json", "\u{feff}{\"workspaces\":[\"packages/*\"]}"),
        LIB,
        LIB_SOURCE,
        USES_LIB,
    ];
    assert_eq!(links(&marked), ["@x/lib -> Unclassified"]);
    assert_eq!(unreadable(&marked), ["package.json"]);
}

#[test]
fn a_base_url_does_not_make_an_unknown_package_local() {
    let config = Config {
        exclude: Some(vec!["src/excluded.ts".to_string()]),
        ..Config::default()
    };
    let found = links_with(
        &[
            ("tsconfig.json", r#"{"compilerOptions":{"baseUrl":"src"}}"#),
            ("src/excluded.ts", "export const a = 1;"),
            ("main.ts", "import 'excluded'; import 'lodash';"),
        ],
        &config,
    );
    assert_eq!(
        found,
        [
            "excluded -> Uncaptured src/excluded.ts",
            "lodash -> Unclassified"
        ]
    );
}

#[test]
fn only_nodes_own_module_names_are_built_in() {
    let main = "import 'process/browser'; import 'sqlite'; import 'node:nope'; import 'fs/foo'; \
                import 'test'; import 'node:test'; import 'fs/promises'; import '_http_agent';";
    assert_eq!(
        links(&[("main.ts", main)]),
        [
            "process/browser -> Unclassified",
            "sqlite -> Unclassified",
            "node:nope -> Unclassified",
            "fs/foo -> Unclassified",
            "test -> Unclassified",
            "node:test -> External",
            "fs/promises -> External",
            "_http_agent -> External",
        ]
    );
}

#[test]
fn a_script_declaration_wins_over_the_library_global() {
    let worker = "declare const self:DedicatedWorkerGlobalScope;function job(){}\
                  class Bus{constructor(port:DedicatedWorkerGlobalScope,serve:()=>void){}}\
                  new Bus(self,job);";
    let output = evidence(&[("worker.ts", worker)], &Config::default());
    let targets: Vec<Option<String>> = output
        .evidence
        .symbol_sites
        .into_iter()
        .filter(|site| site.operand == "self")
        .map(|site| {
            site.target
                .map(|to| format!("{}#{}", to.file, to.qualified_name))
        })
        .collect();
    assert_eq!(targets, [Some("worker.ts#self".to_string())]);
}

/// Each export of `file` as `name: signature`.
fn exports(output: &TypeScriptCollectionOutput, file: &str) -> Vec<String> {
    (output.evidence.modules.iter())
        .filter(|module| module.file == file)
        .flat_map(|module| &module.exports)
        .map(|export| {
            let signature = export.signature.as_deref().unwrap_or_default();
            format!("{}: {signature}", export.name)
        })
        .collect()
}

#[test]
fn output_folders_and_upper_case_files_are_not_program_roots() {
    for stray in ["target/generated.ts", "dist/generated.ts", "A.TS"] {
        let files = [
            (stray, "declare const self: number;"),
            ("worker.ts", "export const s = self;"),
        ];
        let output = evidence(&files, &Config::default());
        assert_eq!(
            exports(&output, "worker.ts"),
            ["s: Window & typeof globalThis"],
            "{stray}"
        );
    }
    for stray in ["target/broken.ts", "A.TS"] {
        let files = [
            (stray, "export const = ;"),
            ("main.ts", "export const x = 1;"),
        ];
        let (_, program) = open(&files, &Config::default());
        assert!(program.syntactic_diagnostic_files().is_empty(), "{stray}");
    }
}

#[test]
fn a_script_declares_a_global_before_a_declaration_file_does() {
    let files = [
        ("a.d.ts", "declare const shared: number;"),
        ("z.ts", "declare const shared: string;"),
        ("main.ts", "export const s = shared;"),
    ];
    let output = evidence(&files, &Config::default());
    assert_eq!(exports(&output, "main.ts"), ["s: string"]);
}

/// Where Rust differs on purpose: TypeScript wants a quoted string here and draws no import.
#[test]
fn a_backtick_names_nodes_module_as_a_quoted_string_does() {
    let found = links(&[
        ("dep.js", "exports.a = 1;"),
        (
            "factory.cjs",
            "const {createRequire} = require(`node:module`);\n\
             module.exports = (file) => { const require = createRequire(file); return require('./dep'); };",
        ),
    ]);
    assert_eq!(found, ["node:module -> External", "./dep -> dep.js"]);
}
