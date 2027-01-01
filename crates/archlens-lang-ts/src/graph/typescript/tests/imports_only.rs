use super::super::LiveSession;
use super::{
    Config, Provider, Snapshot, TsProgram, TypeScriptProvider, to_engine_snapshot,
    to_ts_program_input,
};
use archlens_types::EngineSnapshot;
use archlens_types::graph::ProviderOutput;
use archlens_types::ts_types::ModuleObservation;
use std::collections::BTreeMap;

struct Open(TsProgram);
impl LiveSession for Open {
    fn with_session(
        &self,
        run: &mut dyn FnMut(&mut archlens_tsrs::TsSession<'_>),
    ) -> Result<(), String> {
        self.0.with_session(|s| run(s));
        Ok(())
    }
    fn resolution_limits(&self) -> Vec<archlens_types::ResolutionLimit> {
        self.0.resolution_limits()
    }
}
use super::super::{
    imports::syntax_key,
    names::{Syntax, syntax_of},
};
use crate::ts_evidence::{collect_modules_for_imports, collect_typescript_evidence};

fn sites(
    engine: &EngineSnapshot,
    config: &str,
    narrow: bool,
) -> Vec<(&'static str, ModuleObservation)> {
    let program = TsProgram::open(&to_ts_program_input(engine, Some(config.into()), true)).unwrap();
    program.with_session(|session| {
        let (facts, module_syntax) = if narrow {
            let (facts, syntax) = collect_modules_for_imports(session).unwrap();
            (facts, Some(syntax))
        } else {
            (
                collect_typescript_evidence(session, engine, Vec::new(), None, Vec::new()).unwrap(),
                None,
            )
        };
        let paths: Vec<_> = facts
            .evidence
            .modules
            .iter()
            .map(|m| m.file.clone())
            .collect();
        let syntax = syntax_of(session, &paths);
        if let Some(module_syntax) = module_syntax {
            let collected = Syntax::from_module_sites(module_syntax);
            for observation in &facts.evidence.module_sites {
                let key = syntax_key(&observation.span);
                assert_eq!(collected.imports().get(&key), syntax.imports().get(&key));
            }
        }
        facts
            .evidence
            .module_sites
            .into_iter()
            .map(|obs| {
                let written = syntax.imports()[&syntax_key(&obs.span)].0;
                (written, obs)
            })
            .collect()
    })
}

fn output(engine: &EngineSnapshot, config: &str, narrow: bool) -> ProviderOutput {
    let program = TsProgram::open(&to_ts_program_input(engine, Some(config.into()), true)).unwrap();
    let session = Open(program);
    let provider = TypeScriptProvider::new(&session);
    let mut selected = if narrow {
        provider.imports_only()
    } else {
        provider
    };
    selected.collect(engine).unwrap()
}

fn compare(snapshot: &Snapshot, config: &str) -> Vec<(&'static str, ModuleObservation)> {
    let engine = to_engine_snapshot(snapshot, &Config::default());
    let observed = sites(&engine, config, true);
    // Exact order, including repeated occurrences, syntax, type erasure, spans and resolution.
    assert_eq!(observed, sites(&engine, config, false));
    let full = output(&engine, config, false);
    let narrow = output(&engine, config, true);
    let modules = |p: &ProviderOutput| {
        p.entities
            .iter()
            .filter(|e| {
                e.kind == "module"
                    || e.subkind.as_deref() == Some("import")
                    || e.subkind.as_deref() == Some("external")
            })
            .cloned()
            .collect::<Vec<_>>()
    };
    let edges = |p: &ProviderOutput| {
        p.relations
            .iter()
            .filter(|r| matches!(r.kind.as_str(), "imports" | "re-exports"))
            .cloned()
            .collect::<Vec<_>>()
    };
    let gaps = |p: &ProviderOutput| {
        p.limits
            .iter()
            .filter(|l| l.relation.as_deref() == Some("imports"))
            .cloned()
            .collect::<Vec<_>>()
    };
    assert_eq!(modules(&full), modules(&narrow));
    assert_eq!(edges(&full), edges(&narrow));
    assert_eq!(gaps(&full), gaps(&narrow));
    assert!(narrow.collected.contains("imports"));
    assert!(!narrow.collected.contains("declaration"));
    observed
}

#[test]
fn import_sites_survive_edits_and_shadowing() {
    let main = r#"/// <reference path="./retired.d.ts" />
import { type A, value } from './a';
export { value } from './gone';
function local(require: (s: string) => number) { return require('./shadow'); }
const lazy = import(target);
import { member } from '@demo/lib';
"#;
    let mut snapshot = Snapshot {
        files: [
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"paths":{"@demo/lib":["./packages/lib/index.ts"]}}}"#,
            ),
            ("pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n"),
            (
                "packages/lib/package.json",
                r#"{"name":"@demo/lib","main":"index.ts"}"#,
            ),
            ("packages/lib/index.ts", "export const member = 1;"),
            ("src/main.ts", main),
            ("src/a.ts", "export interface A {}\nexport const value = 1;"),
        ]
        .map(|(k, v)| (k.into(), v.into()))
        .into(),
        ..Snapshot::default()
    };
    let first = compare(&snapshot, "tsconfig.json");
    assert!(
        first
            .iter()
            .any(|(_, s)| s.target.file.as_deref() == Some("packages/lib/index.ts"))
    );
    assert!(
        !first
            .iter()
            .any(|(_, s)| s.specifier.as_deref() == Some("./shadow"))
    );
    assert!(first.iter().any(|(k, s)| *k == "dynamic-import"
        && s.target.state == archlens_types::ModuleTargetState::Dynamic));
    let narrow = output(
        &to_engine_snapshot(&snapshot, &Config::default()),
        "tsconfig.json",
        true,
    );
    for expected in ["./gone", "retired.d.ts"] {
        assert!(narrow.limits.iter().any(|l| l.detail.contains(expected)));
    }
    let edited = main.replace("type A, value", "type A");
    snapshot.files.insert("src/main.ts".into(), edited.clone());
    let before = compare(&snapshot, "tsconfig.json");
    assert_ne!(first, before);
    assert!(
        before
            .iter()
            .any(|(_, s)| s.kind == "type-import" && s.specifier.as_deref() == Some("./a"))
    );
    snapshot.files.insert(
        "src/main.ts".into(),
        edited.replace("import { member } from '@demo/lib';", ""),
    );
    let after = compare(&snapshot, "tsconfig.json");
    assert_eq!(after.len() + 1, before.len());
    assert!(
        after
            .iter()
            .all(|(_, s)| s.specifier.as_deref() != Some("@demo/lib"))
    );
}

#[test]
#[ignore = "requires trial files materialized by the integration driver"]
fn speed_capture_parity() {
    let config = std::env::var("ARCHLENS_TRIAL_CONFIG").unwrap();
    let files: BTreeMap<String, String> = serde_json::from_reader(std::io::stdin().lock()).unwrap();
    let snapshot = Snapshot {
        files,
        ..Snapshot::default()
    };
    assert!(snapshot.files.contains_key(&config));
    let observed = compare(&snapshot, &config);
    assert!(
        observed
            .iter()
            .any(|(_, s)| s.target.state == archlens_types::ModuleTargetState::Internal)
    );
    eprintln!("Compared {} module sites", observed.len());
}
