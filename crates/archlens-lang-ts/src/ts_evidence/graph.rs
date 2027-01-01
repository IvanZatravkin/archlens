use std::collections::HashMap;

use archlens_engine::posix_path::basename;
use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};
use rustc_hash::{FxHashMap, FxHashSet};

use archlens_types::ts_types::{EngineEntity, EngineLocation, EngineRelation, TypeScriptEvidence};

use super::index::DeclIndex;
use super::legacy::source_kind_of;
use super::paths::engine_loc;
use super::syntax::{selected_for_legacy, top_level};

// ---------------------------------------------------------------------------
// Phase 8: Engine entities, containment relations & limits
// ---------------------------------------------------------------------------

pub(super) fn module_entity_id(file: &str) -> String {
    format!("typescript:module:{file}#<module>@1:1")
}

pub(crate) fn push_module_entities(
    evidence: &TypeScriptEvidence,
    entities: &mut Vec<EngineEntity>,
) {
    for module in &evidence.modules {
        let id = module_entity_id(&module.file);
        entities.push(EngineEntity {
            exported: None,
            id,
            kind: "module".to_string(),
            subkind: None,
            provider: "typescript".to_string(),
            name: Some(basename(&module.file).to_string()),
            qualified_name: Some(module.file.clone()),
            location: EngineLocation {
                file: module.file.clone(),
                line: 1,
                column: 1,
                end_line: None,
                end_column: None,
            },
            certainty: "syntax".to_string(),
            text: None,
            attrs: None,
        });
    }
}

fn push_containment_relations(
    emitted: Vec<(String, String, String, EngineLocation)>,
    by_key: &HashMap<String, Vec<String>>,
    relations: &mut Vec<EngineRelation>,
) {
    for (to_id, file, qname, loc) in emitted {
        let mut from_id = None;
        let mut cur = qname.as_str();
        while let Some(dot) = cur.rfind('.') {
            cur = &cur[..dot];
            if let Some(found) = by_key.get(&format!("{file}#{cur}")).and_then(|v| v.first()) {
                from_id = Some(found.clone());
                break;
            }
        }
        let parent_id = from_id.unwrap_or_else(|| module_entity_id(&file));
        relations.push(EngineRelation {
            to_text: None,
            external: None,
            site: None,
            kind: "contains".to_string(),
            from: parent_id,
            to: Some(to_id),
            provider: "typescript".to_string(),
            location: loc,
            certainty: "syntax".to_string(),
            resolved: true,
            attrs: None,
        });
    }
}

fn member_subkind(session: &TsSession<'_>, node: NodeId) -> &'static str {
    match session.read().node_kind(node) {
        SyntaxKind::Constructor => {
            if session.read().node_has_body(node) {
                "constructor"
            } else {
                "signature"
            }
        }
        SyntaxKind::MethodDeclaration => {
            if session.read().node_has_body(node) {
                "method"
            } else {
                "signature"
            }
        }
        SyntaxKind::GetAccessor => {
            if session.read().node_has_body(node) {
                "getter"
            } else {
                "signature"
            }
        }
        SyntaxKind::SetAccessor => {
            if session.read().node_has_body(node) {
                "setter"
            } else {
                "signature"
            }
        }
        SyntaxKind::PropertyDeclaration => "property",
        SyntaxKind::MethodSignature | SyntaxKind::PropertySignature => "type-member",
        SyntaxKind::EnumMember => "enum-member",
        _ => "member",
    }
}

pub(super) fn build_entities_and_relations(
    session: &mut TsSession<'_>,
    index: &DeclIndex,
    evidence: &TypeScriptEvidence,
) -> (Vec<EngineEntity>, Vec<EngineRelation>) {
    // Mirror arch-engine `ts7-session-tree.js` + `normalise-source-tree.js`:
    // only selected declarations (top-level decls, nested functions/classes, class/interface
    // members, enum members, and top-level destructured variable patterns) are registered as
    // canonical EngineEntities. Nested local variables/types are intentionally NOT registered.
    let mut entities = Vec::with_capacity(evidence.modules.len() + evidence.declarations.len() / 2);
    let mut relations = Vec::with_capacity(evidence.declarations.len() / 2);

    push_module_entities(evidence, &mut entities);

    let mut owners: FxHashSet<NodeId> = FxHashSet::default();
    let mut owner_name: FxHashMap<NodeId, String> = FxHashMap::default();
    let mut by_key: HashMap<String, Vec<String>> = HashMap::new();
    let mut emitted: Vec<(String, String, String, EngineLocation)> = Vec::new();

    for &node in index.nodes() {
        let nk = session.read().node_kind(node);
        if nk == SyntaxKind::SourceFile {
            continue;
        }
        let pattern = nk == SyntaxKind::VariableDeclaration
            && session
                .ast()
                .node_declaration_name(node)
                .is_some_and(|nm| session.read().node_kind(nm) != SyntaxKind::Identifier)
            && top_level(session, node);
        if !pattern && !selected_for_legacy(session, node, &owners) {
            continue;
        }
        let ref_opt = index.declaration_at(node);
        let span = session.node_span(node);
        let name = if let Some(r) = ref_opt {
            r.name.clone()
        } else if nk == SyntaxKind::EnumMember || pattern {
            match session.ast().node_declaration_name(node) {
                Some(nm) => session.read().node_text(nm),
                None => continue,
            }
        } else {
            continue;
        };

        let qualified_name = if let Some(r) = ref_opt {
            r.qualified_name.clone()
        } else if pattern {
            name.clone()
        } else if let Some(parent_nm) = session
            .ast()
            .node_parent(node)
            .and_then(|p| owner_name.get(&p))
        {
            format!("{parent_nm}.{name}")
        } else {
            name.clone()
        };

        let fact_kind: &str = if let Some(r) = ref_opt {
            source_kind_of(&r.kind)
        } else if pattern {
            "variable"
        } else {
            "member"
        };
        let entity_kind = if fact_kind == "member" {
            "member"
        } else {
            "declaration"
        };
        let subkind = if entity_kind == "member" {
            member_subkind(session, node)
        } else {
            fact_kind
        };
        let id = format!(
            "typescript:{entity_kind}:{}#{}@{}:{}",
            span.file, qualified_name, span.line, span.column
        );
        let loc = engine_loc(&span);

        owners.insert(node);
        owner_name.insert(node, name.clone());

        by_key
            .entry(format!("{}#{}", span.file, qualified_name))
            .or_default()
            .push(id.clone());

        entities.push(EngineEntity {
            exported: None,
            id: id.clone(),
            kind: entity_kind.to_string(),
            subkind: Some(subkind.to_string()),
            provider: "typescript".to_string(),
            name: Some(name.clone()),
            qualified_name: (qualified_name != name).then_some(qualified_name.clone()),
            location: loc.clone(),
            certainty: "syntax".to_string(),
            text: None,
            attrs: None,
        });
        emitted.push((id, span.file, qualified_name, loc));
    }

    push_containment_relations(emitted, &by_key, &mut relations);

    (entities, relations)
}
