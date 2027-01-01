use std::collections::HashSet;

use archlens_tsrs::TsSession;
use archlens_types::NodeId;
use rustc_hash::FxHashSet;

use archlens_types::ts_types::{
    DeclarationEvidence, ExportEvidence, ModuleEvidence, SignatureEvidence, TypeScriptProbes,
};

use super::answers::Answers;
use super::exports::{ExportRow, exports_of};
use super::index::{DeclIndex, OwnerScope};
use super::signatures::render_signatures;
use super::syntax::{is_callable, is_type_only_decl};

pub(super) fn collect_declarations(
    session: &mut TsSession<'_>,
    index: &DeclIndex,
    answers: &Answers,
    components: &FxHashSet<NodeId>,
    probes: &mut TypeScriptProbes,
) -> (Vec<DeclarationEvidence>, Vec<ModuleEvidence>) {
    let entries: Vec<Vec<ExportRow>> = index
        .sources()
        .iter()
        .map(|&src| exports_of(session, src, answers))
        .collect();

    let mut targets: Vec<NodeId> = index.decl_order().to_vec();
    for rows in &entries {
        for row in rows {
            if let Some(decl) = row.declaration {
                targets.push(decl);
            }
        }
    }

    let rendered = render_signatures(session, &targets, probes);

    let mut overload_components = HashSet::new();
    for &node in components {
        if let Some(ref_) = index.declaration_at(node)
            && is_callable(session, node)
        {
            overload_components.insert(format!(
                "{}\0{}\0{}",
                ref_.file, ref_.kind, ref_.qualified_name
            ));
        }
    }

    let mut declarations = Vec::with_capacity(index.decl_order().len());
    for &node in index.decl_order() {
        let Some(ref_) = index.declaration_at(node).cloned() else {
            continue;
        };
        let owner = index.owner_of(session, node, OwnerScope::Declaration);
        let type_only = is_type_only_decl(session, node);
        let callable = !type_only && is_callable(session, node);
        let key = format!("{}\0{}\0{}", ref_.file, ref_.kind, ref_.qualified_name);
        let component = !type_only
            && (components.contains(&node) || (callable && overload_components.contains(&key)));
        let Some(rend) = rendered.get(&node) else {
            continue;
        };
        declarations.push(DeclarationEvidence {
            decl_ref: ref_,
            location: session.node_span(node),
            owner,
            component: component.then_some(true),
            callable: callable.then_some(true),
            type_only: type_only.then_some(true),
            signature: rend.signature().to_string(),
            signature_evidence: vec![rend.evidence().clone()],
            fingerprint: session.node_semantic_fingerprint(node),
        });
    }

    let mut modules = Vec::with_capacity(index.sources().len());
    for (i, &source) in index.sources().iter().enumerate() {
        let file = session.file_path(source);
        let lines = session.file_lines(source);
        let src_root = session.ast().file_root_node(source);
        let semantic_fingerprint = session.node_semantic_fingerprint(src_root);
        let mut exports = Vec::with_capacity(entries[i].len());
        for row in &entries[i] {
            let location = session.node_span(row.node);
            let target = row
                .declaration
                .and_then(|d| index.declaration_at(d).cloned());
            let rend = row.declaration.and_then(|d| rendered.get(&d));
            let signature = rend.and_then(|r| {
                (r.evidence().status == "available").then(|| r.signature().to_string())
            });
            let detail = if row.incomplete {
                "A declaration for this export is unavailable."
            } else if row.module_namespace {
                "The module namespace has no single declaration signature."
            } else {
                "The checker could not resolve a declaration for this export."
            };
            let signature_evidence =
                rend.map(|r| r.evidence().clone())
                    .unwrap_or_else(|| SignatureEvidence {
                        location: location.clone(),
                        declared_source: None,
                        basis: "compiler".to_string(),
                        status: "unavailable".to_string(),
                        detail: Some(detail.to_string()),
                    });
            exports.push(ExportEvidence {
                name: row.name.to_string(),
                type_only: row.type_only,
                location,
                target,
                signature,
                signature_evidence: Some(signature_evidence),
            });
        }
        modules.push(ModuleEvidence {
            file,
            lines,
            semantic_fingerprint,
            exports,
        });
    }

    (declarations, modules)
}
