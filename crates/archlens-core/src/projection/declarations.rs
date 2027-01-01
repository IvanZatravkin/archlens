use std::collections::BTreeMap;

use archlens_engine::posix_path::basename;
use archlens_engine::snapshot::{DEFAULT_GENERATED, DEFAULT_TESTS, sha256_hex};
use archlens_types::ts_types::{DeclarationEvidence, ModuleEvidence, TypeScriptEvidence};
use archlens_types::{Config, EngineSnapshot};
use indexmap::IndexMap;

use crate::model::{FileInfo, Location, SignatureEvidence, SourceNode, Unknown};

use super::{file_id, id_of, locale_compare};

fn matches_patterns(path: &str, custom: Option<&[String]>, defaults: &[&str]) -> bool {
    match custom {
        Some(patterns) => archlens_engine::snapshot::matches_any(path, patterns),
        None => archlens_engine::snapshot::matches_any_str(path, defaults),
    }
}

/// Collect `signature-unavailable` unknowns from declaration and unlinked export evidence.
pub fn signature_unavailable_unknowns(facts: &TypeScriptEvidence) -> Vec<Unknown> {
    let mut out = Vec::new();
    for declaration in &facts.declarations {
        for evidence in &declaration.signature_evidence {
            if evidence.status == "unavailable" {
                out.push(Unknown {
                    file: evidence.location.file.clone(),
                    line: evidence.location.line,
                    kind: "signature-unavailable".to_string(),
                    detail: evidence
                        .detail
                        .clone()
                        .unwrap_or_else(|| "Signature unavailable".to_string()),
                    location: None,
                    reason: None,
                    candidates: None,
                    selected_signature: None,
                    worker_entry: None,
                });
            }
        }
    }
    for module_entry in &facts.modules {
        for exported in &module_entry.exports {
            if exported.target.is_none()
                && let Some(ref evidence) = exported.signature_evidence
                && evidence.status == "unavailable"
            {
                out.push(Unknown {
                    file: evidence.location.file.clone(),
                    line: evidence.location.line,
                    kind: "signature-unavailable".to_string(),
                    detail: format!(
                        "export {}: {}",
                        exported.name,
                        evidence
                            .detail
                            .as_deref()
                            .unwrap_or("Signature unavailable")
                    ),
                    location: None,
                    reason: None,
                    candidates: None,
                    selected_signature: None,
                    worker_entry: None,
                });
            }
        }
    }
    out
}

fn project_declaration(
    declaration: &DeclarationEvidence,
    test_patterns: Option<&[String]>,
    generated_patterns: Option<&[String]>,
    has_file_node: bool,
) -> SourceNode {
    let decl_ref = &declaration.decl_ref;
    let owner_id = declaration
        .owner
        .as_ref()
        .map(id_of)
        .or_else(|| has_file_node.then(|| file_id(&decl_ref.file)));
    SourceNode {
        id: id_of(decl_ref),
        file: decl_ref.file.clone(),
        name: decl_ref.name.clone(),
        qualified_name: decl_ref.qualified_name.clone(),
        kind: decl_ref.kind.clone(),
        location: Location::from(&declaration.location),
        fingerprint: declaration.fingerprint.clone(),
        signature: declaration.signature.clone(),
        signature_evidence: Some(
            declaration
                .signature_evidence
                .iter()
                .map(SignatureEvidence::from)
                .collect(),
        ),
        exported: false,
        test: matches_patterns(&decl_ref.file, test_patterns, DEFAULT_TESTS),
        generated: matches_patterns(&decl_ref.file, generated_patterns, DEFAULT_GENERATED),
        owner_id,
        component: declaration.component.filter(|&v| v),
        callable: declaration.callable.filter(|&v| v),
        type_only: declaration.type_only.filter(|&v| v),
        package_name: None,
        import_resolution: None,
        import_candidates: None,
        external_packages: None,
    }
}

fn module_file_node(
    module: &ModuleEvidence,
    test_patterns: Option<&[String]>,
    generated_patterns: Option<&[String]>,
) -> SourceNode {
    let id = file_id(&module.file);
    SourceNode {
        id,
        file: module.file.clone(),
        name: basename(&module.file).to_string(),
        qualified_name: module.file.clone(),
        kind: "file".to_string(),
        location: Location {
            file: module.file.clone(),
            line: 1,
            end_line: module.lines,
            column: 1,
            end_column: None,
            start: None,
            end: None,
        },
        fingerprint: module.semantic_fingerprint.clone(),
        signature: String::new(),
        signature_evidence: None,
        exported: false,
        test: matches_patterns(&module.file, test_patterns, DEFAULT_TESTS),
        generated: matches_patterns(&module.file, generated_patterns, DEFAULT_GENERATED),
        owner_id: None,
        component: None,
        callable: None,
        type_only: None,
        package_name: None,
        import_resolution: None,
        import_candidates: None,
        external_packages: None,
    }
}

fn merge_declaration(previous: &mut SourceNode, node: SourceNode) {
    previous.signature.push('\n');
    previous.signature.push_str(&node.signature);
    if let Some(ev) = node.signature_evidence {
        previous
            .signature_evidence
            .get_or_insert_with(Vec::new)
            .extend(ev);
    }
    let combined = format!("{}{}", previous.fingerprint, node.fingerprint);
    previous.fingerprint = sha256_hex(&combined);
    previous.location.end_line = node.location.end_line;
    previous.location.end_column = node.location.end_column;
    previous.location.end = node.location.end;
    if node.component == Some(true) {
        previous.component = Some(true);
    }
    if node.callable == Some(true) {
        previous.callable = Some(true);
    }
    if node.type_only == Some(true) {
        previous.type_only = Some(true);
    }
}

fn project_file_infos(
    facts: &TypeScriptEvidence,
    snapshot: &EngineSnapshot,
    nodes: &mut BTreeMap<String, SourceNode>,
    test_patterns: Option<&[String]>,
    generated_patterns: Option<&[String]>,
) -> Vec<FileInfo> {
    let mut files: Vec<FileInfo> = facts
        .modules
        .iter()
        .map(|module| {
            let text = snapshot.files.get(&module.file).unwrap_or_else(|| {
                panic!("Missing captured source text for module: {}", module.file)
            });
            let mut exports: IndexMap<String, Option<String>> = IndexMap::new();
            for item in &module.exports {
                if let Some(ref target) = item.target
                    && let Some(target_node) = nodes.get_mut(&id_of(target))
                {
                    target_node.exported = true;
                }
                if let Some(current) = exports.get_mut(&item.name) {
                    *current = match (current.as_deref(), item.signature.as_deref()) {
                        (Some(cur), Some(sig)) => Some(format!("{cur}\n{sig}")),
                        _ => None,
                    };
                } else {
                    exports.insert(item.name.clone(), item.signature.clone());
                }
            }
            FileInfo {
                path: module.file.clone(),
                hash: sha256_hex(text),
                semantic_hash: module.semantic_fingerprint.clone(),
                lines: module.lines,
                exports,
                test: matches_patterns(&module.file, test_patterns, DEFAULT_TESTS),
                generated: matches_patterns(&module.file, generated_patterns, DEFAULT_GENERATED),
            }
        })
        .collect();

    // `stable(files, file => file.path)`: `localeCompare`.
    files.sort_by(|a, b| locale_compare(&a.path, &b.path));
    files
}

/// Project canonical engine declaration and module evidence into ArchLens logical nodes and file summaries.
pub fn project_declarations(
    facts: &TypeScriptEvidence,
    snapshot: &EngineSnapshot,
    config: &Config,
) -> (Vec<SourceNode>, Vec<FileInfo>) {
    let test_patterns = config.tests.as_deref();
    let generated_patterns = config.generated.as_deref();
    let mut nodes: BTreeMap<String, SourceNode> = BTreeMap::new();

    for module in &facts.modules {
        let id = file_id(&module.file);
        nodes
            .entry(id)
            .or_insert_with(|| module_file_node(module, test_patterns, generated_patterns));
    }

    for declaration in &facts.declarations {
        let has_file_node = nodes.contains_key(&file_id(&declaration.decl_ref.file));
        let node = project_declaration(
            declaration,
            test_patterns,
            generated_patterns,
            has_file_node,
        );
        if let Some(previous) = nodes.get_mut(&node.id) {
            merge_declaration(previous, node);
        } else {
            nodes.insert(node.id.clone(), node);
        }
    }

    let files = project_file_infos(
        facts,
        snapshot,
        &mut nodes,
        test_patterns,
        generated_patterns,
    );
    (nodes.into_values().collect(), files)
}
