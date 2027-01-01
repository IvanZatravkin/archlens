use std::collections::HashMap;

use crate::ts_evidence::{
    Collection, collect_modules_for_imports, collect_typescript_evidence_inner,
    push_module_entities,
};
use archlens_engine::snapshot::js_locale_cmp;
use archlens_tsrs::TsSession;
use archlens_types::EngineSnapshot;

use super::external_jsx::external_jsx_from_imports;
use super::heritage::heritage;
use super::imports::imports;
use super::limits::{out_of_scope, symbol_limits};
use super::literals::literals;
use super::names::Syntax;
use super::symbols::{declarations, symbol_relations};
use super::{PROVIDER, ProviderOutput};

pub(super) fn collect(
    session: &mut TsSession<'_>,
    snapshot: &EngineSnapshot,
    include_intrinsic_jsx: bool,
    include_external_jsx: bool,
) -> Result<ProviderOutput, String> {
    let (facts, module_syntax) = collect_typescript_evidence_inner(
        session,
        snapshot,
        Vec::new(),
        None,
        Vec::new(),
        Collection::Query {
            include_intrinsic_jsx,
        },
    )?;
    let mut files: Vec<String> = facts
        .evidence
        .modules
        .iter()
        .map(|module| module.file.clone())
        .collect();
    files.sort_by(|a, b| js_locale_cmp(a, b));
    let rank: HashMap<&str, usize> = files
        .iter()
        .enumerate()
        .map(|(index, file)| (file.as_str(), index))
        .collect();

    let mut output = ProviderOutput {
        provider: PROVIDER.to_string(),
        collected: [
            "module",
            "declaration",
            "imports",
            "heritage",
            "package:external",
            "site:import",
            "member",
            "site",
            "site:literal",
            "site:call",
            "site:construct",
            "site:jsx",
            "site:reference",
            "site:type-reference",
            "relation:calls",
            "relation:constructs",
            "relation:jsx",
            "relation:references",
            "relation:type-references",
        ]
        .map(str::to_string)
        .into(),
        ..ProviderOutput::default()
    };
    let names = declarations(snapshot, &facts, &rank, &mut output);
    symbol_relations(&facts, &names, &rank, &mut output);
    let mut syntax = Syntax::from_module_sites(module_syntax);
    syntax.collect_calls_and_classes(session, &files);
    literals(session, &syntax, &names, &mut output);
    imports(
        session,
        snapshot,
        &facts,
        &syntax,
        &names,
        &rank,
        &mut output,
    );
    if include_external_jsx {
        external_jsx_from_imports(session, &mut output);
    }
    heritage(session, &facts, &syntax, &names, &mut output);
    symbol_limits(&facts, &names, &mut output);
    out_of_scope(&facts, &syntax, &names, &rank, &mut output);
    Ok(output)
}

pub(super) fn collect_imports(
    session: &mut TsSession<'_>,
    snapshot: &EngineSnapshot,
) -> Result<ProviderOutput, String> {
    let (mut facts, module_syntax) = collect_modules_for_imports(session)?;
    let mut files: Vec<String> = facts
        .evidence
        .modules
        .iter()
        .map(|m| m.file.clone())
        .collect();
    files.sort_by(|a, b| js_locale_cmp(a, b));
    let rank: HashMap<&str, usize> = files
        .iter()
        .enumerate()
        .map(|(i, f)| (f.as_str(), i))
        .collect();
    let syntax = Syntax::from_module_sites(module_syntax);
    push_module_entities(&facts.evidence, &mut facts.entities);
    let mut output = ProviderOutput {
        provider: PROVIDER.to_string(),
        collected: ["module", "imports", "package:external", "site:import"]
            .map(str::to_string)
            .into(),
        ..ProviderOutput::default()
    };
    let names = declarations(snapshot, &facts, &rank, &mut output);
    imports(
        session,
        snapshot,
        &facts,
        &syntax,
        &names,
        &rank,
        &mut output,
    );
    out_of_scope(&facts, &syntax, &names, &rank, &mut output);
    Ok(output)
}
