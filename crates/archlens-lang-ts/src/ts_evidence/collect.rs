use std::collections::HashMap;

use archlens_engine::snapshot::js_locale_cmp;
use archlens_tsrs::TsSession;
use archlens_types::ts_types::{
    ModuleEvidence, TypeScriptCollectionOutput, TypeScriptEvidence, TypeScriptProbes,
};
use archlens_types::{EngineSnapshot, FileId, ResolutionLimit};

use super::answers::query_sites;
use super::declarations::collect_declarations;
use super::graph::build_entities_and_relations;
use super::index::{collect_import_index, collect_index};
use super::limits::build_limits;
use super::modules::{ModuleSyntax, collect_modules};
use super::paths::declared_package_names;
use super::relations::collect_relations;
use super::sites::plan_sites;

fn ordered_sources(session: &mut TsSession<'_>) -> Vec<FileId> {
    // Mirror arch-engine provider.js `sourcesOf`: declaration files (.d.ts/.d.mts/.d.cts) and
    // JSON files remain in the TsProgram for type resolution, but are not review source modules.
    let mut user_files: Vec<FileId> = session
        .user_files()
        .into_iter()
        .filter(|&fid| super::is_ts_provider_source(&session.file_path(fid)))
        .collect();
    // `orderedInputs`: `filePath.localeCompare`.
    let paths: HashMap<FileId, String> = user_files
        .iter()
        .map(|&fid| (fid, session.file_path(fid)))
        .collect();
    user_files.sort_by(|a, b| js_locale_cmp(&paths[a], &paths[b]));
    user_files
}

pub(crate) fn collect_modules_for_imports(
    session: &mut TsSession<'_>,
) -> Result<(TypeScriptCollectionOutput, ModuleSyntax), String> {
    let files = ordered_sources(session);
    let index = collect_import_index(session, &files);
    let (module_sites, _, syntax_sites) = collect_modules(session, &index, true)?.into_parts();
    // Only paths are projected for module rows. No export or signature data escapes.
    let modules = files
        .into_iter()
        .map(|file| ModuleEvidence {
            file: session.file_path(file),
            lines: 0,
            semantic_fingerprint: String::new(),
            exports: Vec::new(),
        })
        .collect();
    Ok((
        TypeScriptCollectionOutput {
            evidence: TypeScriptEvidence {
                modules,
                declarations: Vec::new(),
                module_sites,
                symbol_sites: Vec::new(),
                dynamic_boundaries: Vec::new(),
                diagnostics: Vec::new(),
                base_url_compatibility: None,
            },
            symbol_relations: Vec::new(),
            entities: Vec::new(),
            relations: Vec::new(),
            limits: Vec::new(),
            probes: TypeScriptProbes::default(),
        },
        syntax_sites,
    ))
}

pub(crate) enum Collection {
    Replay,
    Compact,
    Query { include_intrinsic_jsx: bool },
}

pub(crate) fn collect_typescript_evidence_inner(
    session: &mut TsSession<'_>,
    snapshot: &EngineSnapshot,
    diagnostics: Vec<String>,
    base_url_compatibility: Option<String>,
    resolution_limits: Vec<ResolutionLimit>,
    mode: Collection,
) -> Result<(TypeScriptCollectionOutput, ModuleSyntax), String> {
    let include_replay_graph = !matches!(mode, Collection::Compact);
    let user_files = ordered_sources(session);
    let index = collect_index(session, &user_files);
    let sites = plan_sites(session, index.nodes());
    let mut answers = query_sites(session, &index, &sites);

    let declared_packages = declared_package_names(snapshot);
    let module_result = collect_modules(session, &index, matches!(mode, Collection::Query { .. }))?;

    let rel_result = collect_relations(
        session,
        snapshot,
        &index,
        &sites,
        &mut answers,
        &module_result,
        matches!(
            mode,
            Collection::Query {
                include_intrinsic_jsx: true
            }
        ),
    );

    let (symbol_sites, dynamic_boundaries, components, symbol_relations, selected_rows) =
        rel_result.into_parts();
    let (module_sites, _, syntax) = module_result.into_parts();

    let mut probes = TypeScriptProbes {
        type_rows: Vec::new(),
        selected_rows: if include_replay_graph {
            selected_rows
        } else {
            Vec::new()
        },
    };

    let (declarations, modules) =
        collect_declarations(session, &index, &answers, &components, &mut probes);

    let evidence = TypeScriptEvidence {
        modules,
        declarations,
        module_sites,
        symbol_sites,
        dynamic_boundaries,
        diagnostics,
        base_url_compatibility,
    };

    let (entities, relations) = if include_replay_graph {
        build_entities_and_relations(session, &index, &evidence)
    } else {
        (Vec::new(), Vec::new())
    };
    let limits = build_limits(
        snapshot,
        &evidence,
        &symbol_relations,
        &declared_packages,
        resolution_limits,
    );

    let facts = TypeScriptCollectionOutput {
        evidence,
        symbol_relations: if include_replay_graph {
            symbol_relations
        } else {
            Vec::new()
        },
        entities,
        relations,
        limits,
        probes: if include_replay_graph {
            probes
        } else {
            TypeScriptProbes::default()
        },
    };
    Ok((facts, syntax))
}
