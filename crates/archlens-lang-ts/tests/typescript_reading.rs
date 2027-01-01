//! How TypeScript code is read where a wrong reading would claim more than the code shows. Each
//! case's `expected` is what the TypeScript version answers, as
//! `node scripts/record-typescript-reading.cjs` wrote it.

use std::collections::BTreeMap;

use archlens_engine::snapshot::{resolve_snapshot_tsconfig, to_engine_snapshot};
use archlens_lang_ts::{collect_typescript_evidence, to_ts_program_input};
use archlens_tsrs::TsProgram;
use archlens_types::{Config, ModuleTargetState, Snapshot, Span};
use serde::Deserialize;

#[derive(Deserialize)]
struct Case {
    files: BTreeMap<String, String>,
    expected: Vec<String>,
}

fn at(span: &Span) -> String {
    format!("{}:{}:{}", span.file, span.line, span.column)
}

fn answer(files: BTreeMap<String, String>) -> Vec<String> {
    let snapshot = Snapshot {
        files: files.into_iter().collect(),
        ..Default::default()
    };
    let config = Config::default();
    let engine = to_engine_snapshot(&snapshot, &config);
    let (tsconfig, _) = resolve_snapshot_tsconfig(&engine, &config);
    let program = TsProgram::open(&to_ts_program_input(&engine, tsconfig, true)).unwrap();
    let evidence = program.with_session(|session| {
        collect_typescript_evidence(session, &engine, Vec::new(), None, Vec::new())
    });
    let evidence = match evidence {
        Ok(output) => output.evidence,
        Err(refusal) => return vec![format!("refused: {refusal}")],
    };
    let calls = evidence
        .symbol_sites
        .iter()
        .filter(|site| site.kind == "call" || site.kind == "construct")
        .map(|site| {
            let to = site.target.as_ref().map_or_else(
                || "?".to_string(),
                |t| format!("{}#{}", t.file, t.qualified_name),
            );
            let mut line = format!("{} {} -> {to}", site.kind, at(&site.span));
            if let Some(reason) = &site.reason {
                let mut among: Vec<String> = site.candidates.iter().flatten().map(at).collect();
                among.sort();
                line.push_str(&format!(" | {reason} | {}", among.join(" ")));
            }
            line
        });
    let imports = evidence.module_sites.iter().map(|site| {
        let state = match site.target.state {
            ModuleTargetState::Internal => "internal",
            ModuleTargetState::External => "external",
            ModuleTargetState::LocalMissing => "local-missing",
            ModuleTargetState::Unclassified => "unclassified",
            ModuleTargetState::Dynamic => "dynamic",
            ModuleTargetState::Uncaptured => "uncaptured",
        };
        format!(
            "import {} {} -> {state} {}",
            at(&site.span),
            site.specifier.as_deref().unwrap_or("undefined"),
            site.target.file.as_deref().unwrap_or("-")
        )
    });
    calls.chain(imports).collect()
}

fn check(name: &str) {
    let mut cases: BTreeMap<String, Case> =
        serde_json::from_str(include_str!("typescript_reading.json")).unwrap();
    let case = cases.remove(name).unwrap();
    assert_eq!(answer(case.files), case.expected, "{name}");
}

macro_rules! cases {
    ($($test:ident => $($case:literal),+;)+) => {
        $(#[test]
        fn $test() {
            $(check($case);)+
        })+
    };
}

cases! {
    a_missing_constructor_leaves_a_choice_unresolved => "constructorChoice", "constructorSharedByType";
    an_injected_require_is_not_nodes => "injectedLoader", "nodeLoader";
    a_scope_only_the_runtime_decides_is_refused =>
        "blockFunction", "conditionalFunction", "withStatement", "strictBlockFunction";
    declared_wrapped_and_aliased_loaders_still_import =>
        "ambientRequire", "wrapperVariable", "aliasAcrossLines";
    a_registry_lists_what_a_spread_leaves => "spreadOverwrites", "spreadAdds";
    a_relative_import_in_a_named_module_resolves => "ambientModuleImport", "augmentedModuleImport";
}
