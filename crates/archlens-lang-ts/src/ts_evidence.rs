mod answers;
mod collect;
mod declarations;
mod dynamic;
mod exports;
mod graph;
mod index;
mod legacy;
mod limits;
mod loaders;
mod modules;
mod origins;
mod paths;
mod references;
mod relations;
mod routes;
mod signatures;
mod sites;
mod syntax;
#[cfg(test)]
mod tests;
mod values;

pub(crate) use self::graph::push_module_entities;
pub(crate) use self::paths::{declared_package_names, package_name_of};
pub(crate) use self::values::collect_values;

pub(crate) use self::collect::{
    Collection, collect_modules_for_imports, collect_typescript_evidence_inner,
};

use archlens_engine::snapshot::{EXCLUDED_DIRECTORIES, is_excluded_directory};
use archlens_tsrs::TsSession;
use archlens_types::languages::{Language, is_declaration_file};
use archlens_types::ts_types::TypeScriptCollectionOutput;
use archlens_types::{EngineSnapshot, ResolutionLimit};

fn is_excluded_directory_path(path: &str) -> bool {
    path.rsplit_once('/').is_some_and(|(directory, _)| {
        is_excluded_directory(directory, &EXCLUDED_DIRECTORIES)
            || directory
                .split('/')
                .any(|segment| segment == "node_modules")
    })
}

pub(crate) fn is_ts_provider_input(path: &str) -> bool {
    path.rsplit_once('.')
        .is_some_and(|(_, suffix)| Language::TypeScript.entry().extensions.contains(&suffix))
        && !is_excluded_directory_path(path)
}

fn is_ts_provider_source(path: &str) -> bool {
    is_ts_provider_input(path) && !is_declaration_file(path)
}

// @topic ts-compiler-adapter
/// Refuses, with arch-engine's message, a file whose `require` binding only the runtime decides.
pub fn collect_typescript_evidence(
    session: &mut TsSession<'_>,
    snapshot: &EngineSnapshot,
    diagnostics: Vec<String>,
    base_url_compatibility: Option<String>,
    resolution_limits: Vec<ResolutionLimit>,
) -> Result<TypeScriptCollectionOutput, String> {
    collect::collect_typescript_evidence_inner(
        session,
        snapshot,
        diagnostics,
        base_url_compatibility,
        resolution_limits,
        Collection::Replay,
    )
    .map(|(facts, _)| facts)
}

// @topic ts-compiler-adapter
/// Compact collector for production `facts` / `review` paths: produces identical
/// `TypeScriptEvidence` and `limits`, skipping replay-only `entities`, `relations`,
/// `symbol_relations`, and `probes` to save wall time and RSS.
pub fn collect_typescript_evidence_compact(
    session: &mut TsSession<'_>,
    snapshot: &EngineSnapshot,
    diagnostics: Vec<String>,
    base_url_compatibility: Option<String>,
    resolution_limits: Vec<ResolutionLimit>,
) -> Result<TypeScriptCollectionOutput, String> {
    collect::collect_typescript_evidence_inner(
        session,
        snapshot,
        diagnostics,
        base_url_compatibility,
        resolution_limits,
        Collection::Compact,
    )
    .map(|(facts, _)| facts)
}
