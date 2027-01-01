use std::collections::HashSet;

use archlens_tsrs::is_node_builtin;
use archlens_types::languages::is_declaration_file;
use archlens_types::ts_types::{
    EngineLimit, EngineLocation, SymbolRelationFact, TypeScriptEvidence,
};
use archlens_types::{EngineSnapshot, ModuleTargetState, ResolutionLimit};

use super::paths::{engine_loc, package_name_of};

fn collect_import_limits(
    evidence: &TypeScriptEvidence,
    module_files: &HashSet<&str>,
    declared_packages: &HashSet<String>,
    has_installed_deps: bool,
    limits: &mut Vec<EngineLimit>,
) -> (Vec<EngineLimit>, Vec<EngineLimit>) {
    // TypeScript adds these in passes over separate lists: undeclared externals here, the
    // unresolved local imports next, and the targets outside the universe after the symbol ones.
    let mut unresolved = Vec::new();
    let mut outside = Vec::new();

    // 1. Undeclared/unresolved external imports (`normalise-source-tree.js:158-165`)
    for obs in &evidence.module_sites {
        let type_only = obs.kind == "type-import";
        match obs.target.state {
            ModuleTargetState::External | ModuleTargetState::Unclassified => {
                if let Some(ref spec) = obs.specifier {
                    let pkg = package_name_of(spec);
                    let missing = !is_node_builtin(spec)
                        && (!declared_packages.contains(&pkg)
                            || (obs.target.file.is_none() && has_installed_deps));
                    if missing {
                        limits.push(EngineLimit {
                            path_kind: None,
                            provider: "typescript".to_string(),
                            kind: "unresolved-import".to_string(),
                            detail: format!(
                                "Import '{spec}' is undeclared or could not be resolved in installed dependencies"
                            ),
                            location: Some(engine_loc(&obs.span)),
                            relation: Some("imports".to_string()),
                            target_file: None,
                            type_only: Some(type_only),
                            ..EngineLimit::default()
                        });
                    }
                }
            }
            ModuleTargetState::LocalMissing
            | ModuleTargetState::Dynamic
            | ModuleTargetState::Uncaptured => {
                let spec = obs.specifier.as_deref().unwrap_or("");
                let target_file = (obs.target.state == ModuleTargetState::Uncaptured)
                    .then(|| obs.target.file.clone())
                    .flatten();
                let (kind, detail) = match &target_file {
                    Some(tf) => (
                        "uncaptured".to_string(),
                        format!("{tf} is present in the snapshot inventory but was not collected"),
                    ),
                    None => (
                        "unresolved-import".to_string(),
                        format!("import '{spec}' did not resolve"),
                    ),
                };
                unresolved.push(EngineLimit {
                    path_kind: None,
                    provider: "typescript".to_string(),
                    kind,
                    detail,
                    location: Some(EngineLocation {
                        file: obs.span.file.clone(),
                        line: obs.span.line,
                        column: 0,
                        end_line: None,
                        end_column: None,
                    }),
                    relation: Some("imports".to_string()),
                    target_file,
                    type_only: Some(type_only),
                    ..EngineLimit::default()
                });
            }
            ModuleTargetState::Internal => {
                // Mirror `modules.js:141-143`: non-JS/TS resource files are skipped unless `includeResourceEdges` is set.
                if let Some(ref tf) = obs.target.file
                    && !module_files.contains(tf.as_str())
                    && super::is_ts_provider_input(tf)
                {
                    outside.push(EngineLimit {
                        path_kind: None,
                        provider: "typescript".to_string(),
                        kind: "uncaptured".to_string(),
                        detail: format!(
                            "{tf} is outside the typescript provider universe; facts for this import target are missing"
                        ),
                        location: Some(EngineLocation {
                            file: obs.span.file.clone(),
                            line: obs.span.line,
                            column: 0,
                            end_line: None,
                            end_column: None,
                        }),
                        relation: Some("imports".to_string()),
                        target_file: Some(tf.clone()),
                        type_only: Some(type_only),
                        ..EngineLimit::default()
                    });
                }
            }
        }
    }

    (unresolved, outside)
}

fn push_symbol_target_limits(
    symbol_relations: &[SymbolRelationFact],
    evidence: &TypeScriptEvidence,
    module_files: &HashSet<&str>,
    limits: &mut Vec<EngineLimit>,
) {
    // 2. Known symbol targets outside provider universe (`normalise-source-tree.js:198-206`)
    for rel in symbol_relations {
        if rel.external == Some(true) {
            continue;
        }
        if let Some(ref target) = rel.target
            && !module_files.contains(target.file_path.as_str())
        {
            limits.push(EngineLimit {
                path_kind: None,
                provider: "typescript".to_string(),
                kind: "uncaptured".to_string(),
                detail: format!(
                    "{} is a known symbol target outside the typescript provider universe",
                    target.file_path
                ),
                location: Some(EngineLocation {
                    file: rel.evidence.file_path.clone(),
                    line: rel.evidence.line,
                    column: rel.evidence.column,
                    end_line: None,
                    end_column: None,
                }),
                relation: Some("symbols".to_string()),
                target_file: Some(target.file_path.clone()),
                type_only: None,
                ..EngineLimit::default()
            });
        }
    }

    // 3. Candidate symbol targets outside provider universe (`normalise-source-tree.js:210-222`)
    for site in &evidence.symbol_sites {
        if site.target.is_some() || site.reason.is_none() {
            continue;
        }
        if let Some(ref cands) = site.candidates {
            let mut seen_tf: HashSet<&str> = HashSet::new();
            for cand in cands {
                if !seen_tf.insert(cand.file.as_str()) {
                    continue;
                }
                if module_files.contains(cand.file.as_str())
                    || cand.file.starts_with('/')
                    || cand.file.starts_with("/__arch_engine_ts7__/lib/")
                    || cand.file.starts_with("bundled:///")
                    || cand.file.split('/').any(|s| s == "node_modules")
                {
                    continue;
                }
                limits.push(EngineLimit {
                    path_kind: None,
                    provider: "typescript".to_string(),
                    kind: "uncaptured".to_string(),
                    detail: format!(
                        "{} is a candidate symbol target outside the typescript provider universe",
                        cand.file
                    ),
                    location: Some(EngineLocation {
                        file: site.span.file.clone(),
                        line: site.span.line,
                        column: site.span.column,
                        end_line: None,
                        end_column: None,
                    }),
                    relation: Some("symbols".to_string()),
                    target_file: Some(cand.file.clone()),
                    type_only: None,
                    ..EngineLimit::default()
                });
            }
        }
    }
}

pub(super) fn build_limits(
    snapshot: &EngineSnapshot,
    evidence: &TypeScriptEvidence,
    symbol_relations: &[SymbolRelationFact],
    declared_packages: &HashSet<String>,
    resolution_limits: Vec<ResolutionLimit>,
) -> Vec<EngineLimit> {
    let mut limits = Vec::new();
    let module_files: HashSet<&str> = evidence.modules.iter().map(|m| m.file.as_str()).collect();
    let has_installed_deps = snapshot
        .files
        .keys()
        .any(|p| p.split('/').any(|seg| seg == "node_modules"));

    let (mut unresolved, mut outside) = collect_import_limits(
        evidence,
        &module_files,
        declared_packages,
        has_installed_deps,
        &mut limits,
    );
    limits.append(&mut unresolved);

    push_symbol_target_limits(symbol_relations, evidence, &module_files, &mut limits);
    limits.append(&mut outside);

    // 4. Resolution limits (`typescript.js:173-174`)
    for lim in resolution_limits {
        limits.push(EngineLimit {
            path_kind: None,
            provider: "typescript".to_string(),
            kind: "not-collected".to_string(),
            detail: lim.detail,
            location: lim.file.map(|file| EngineLocation {
                file,
                line: 0,
                column: 0,
                end_line: None,
                end_column: None,
            }),
            relation: Some("imports".to_string()),
            target_file: None,
            type_only: None,
            ..EngineLimit::default()
        });
    }

    // 5. Declaration files in universe (`typescript.js:175-180`)
    for file in snapshot.files.keys() {
        if super::is_ts_provider_input(file) && is_declaration_file(file) {
            limits.push(EngineLimit {
                path_kind: None,
                provider: "typescript".to_string(),
                kind: "not-collected".to_string(),
                detail: "Declaration files supply types only. Their imports were not collected."
                    .to_string(),
                location: Some(EngineLocation {
                    file: file.clone(),
                    line: 0,
                    column: 0,
                    end_line: None,
                    end_column: None,
                }),
                relation: Some("imports".to_string()),
                target_file: None,
                type_only: None,
                ..EngineLimit::default()
            });
        }
    }

    limits
}
