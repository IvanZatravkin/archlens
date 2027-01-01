use std::collections::HashMap;

use archlens_tsrs::TsSession;
use archlens_types::SyntaxKind;
use serde_json::json;

use archlens_types::ts_types::{DeclRef, EngineEntity, TypeScriptCollectionOutput};

use super::names::{Names, Span, Syntax, span_of};
use super::sites::{location, relation};
use super::{ClassFact, ProviderOutput, SourceTreeFacts};

/// Heritage clauses of the classes, and the class facts beside the graph.
pub(super) fn heritage(
    session: &mut TsSession<'_>,
    facts: &TypeScriptCollectionOutput,
    syntax: &Syntax,
    names: &Names,
    output: &mut ProviderOutput,
) {
    let classes: HashMap<Span, EngineEntity> = output
        .entities
        .iter()
        .filter(|e| e.subkind.as_deref() == Some("class"))
        .filter_map(|e| {
            let at = &e.location;
            let span = (
                at.file.clone(),
                at.line,
                at.column,
                at.end_line?,
                at.end_column?,
            );
            Some((span, e.clone()))
        })
        .collect();
    let targets: HashMap<Span, &DeclRef> = facts
        .evidence
        .symbol_sites
        .iter()
        .filter(|s| s.kind == "heritage" && s.reason.is_none())
        .filter_map(|s| {
            let at = &s.span;
            let span = (
                at.file.clone(),
                at.line,
                at.column,
                at.end_line,
                at.end_column,
            );
            Some((span, s.target.as_ref()?))
        })
        .collect();
    let mut tree = SourceTreeFacts::default();
    for &node in syntax.classes() {
        let Some(class) = classes.get(&span_of(session, node)) else {
            continue;
        };
        let at = &class.location;
        tree.classes.push(ClassFact {
            file_path: at.file.clone(),
            name: class.name.clone().unwrap_or_default(),
            qualified_name: class.qualified_name.clone(),
            exported: class.exported == Some(true),
            is_abstract: session
                .read()
                .node_has_modifier(node, SyntaxKind::AbstractKeyword),
            line: at.line,
            column: at.column,
        });
        for clause in session.ast().node_children(node) {
            if session.read().node_kind(clause) != SyntaxKind::HeritageClause {
                continue;
            }
            let kind = if session.read().node_text(clause).starts_with("implements") {
                "implements"
            } else {
                "extends"
            };
            for element in session.ast().node_children(clause) {
                let span = span_of(session, element);
                let text = session.read().node_text(element);
                let target = targets.get(&span);
                let base = target
                    .and_then(|t| names.entity(&t.file, &t.qualified_name, None))
                    .map(str::to_string);
                let target_name = target.map_or(text.as_str(), |t| t.name.as_str());
                let mut edge = relation(
                    "heritage",
                    &class.id,
                    base,
                    location(&at.file, span.1, span.2, None),
                    "compiler",
                );
                edge.resolved = target.is_some();
                edge.attrs = Some(json!({ "heritage": kind, "targetName": target_name }));
                if edge.to.is_none() {
                    edge.to_text = Some(text.clone());
                }
                output.relations.push(edge);
            }
        }
    }
    output.source_tree = Some(tree);
}
