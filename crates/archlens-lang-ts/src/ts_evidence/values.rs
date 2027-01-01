//! Targeted compiler observations. A request contributes only to its own file rows.
use std::collections::{HashMap, HashSet};

use archlens_engine::graph::{limits::limit, value_file_filter};
use archlens_tsrs::TsSession;
use archlens_types::graph::{ProviderOutput, ValueFacts, ValueQuery, ValueRequest};
use archlens_types::languages::COMPILER_PROVIDER;
use archlens_types::{
    EngineEntity, EngineLocation, FileId, NodeId, SymbolId, SyntaxKind as K, TypeId,
};
use serde_json::{Value, json};

use super::answers::{Answers, populate_module_exports};
use super::exports::exports_of;
use super::paths::engine_loc;
use super::references::operand_of;
use matching::{Reference, reference};

mod entries;
mod matching;

pub(crate) fn collect_values(
    session: &mut TsSession<'_>,
    requests: &[ValueRequest],
    graph: &mut ProviderOutput,
) {
    let mut answers = Answers::default();
    for request in requests {
        let target = match &request.query {
            ValueQuery::Exports { file, name } => requested_type(session, file, name),
            ValueQuery::Entries(_) => None,
            ValueQuery::RustModules | ValueQuery::IntrinsicJsx | ValueQuery::ExternalJsx => {
                continue;
            }
        };
        let selected = value_file_filter(request);
        let by_file = graph.values.entry(request.query.clone()).or_default();
        for module in graph.entities.iter().filter(|e| e.kind == "module") {
            let path = &module.location.file;
            if by_file.contains_key(path) || !selected(path) {
                continue;
            }
            let Some(source) = session.file_for_path(path) else {
                continue;
            };
            let facts = by_file.entry(path.clone()).or_default();
            match &request.query {
                ValueQuery::Entries(name) => {
                    entries::collect(session, &mut answers, source, name, facts)
                }
                ValueQuery::Exports { file, name } => {
                    if target.is_none() {
                        gap(
                            facts,
                            "value-export",
                            &module.location,
                            format!("Cannot read type export {name} in {file}"),
                        );
                    }
                    collect_exports(session, &mut answers, source, target, facts);
                }
                ValueQuery::RustModules | ValueQuery::IntrinsicJsx | ValueQuery::ExternalJsx => {
                    unreachable!("filtered before indexing")
                }
            }
        }
    }
}

fn requested_type(
    session: &mut TsSession<'_>,
    file: &str,
    name: &str,
) -> Option<(SymbolId, TypeId)> {
    let source = session.file_for_path(file)?;
    let module = session.symbols().module_symbol(source)?;
    let public = session
        .symbols()
        .exports_of_module(module)
        .into_iter()
        .find(|&sym| session.read().symbol_info(sym).name == name)?;
    let symbol = session.symbols().resolve_alias(public)?;
    let declarations = matching::type_declarations(session, symbol);
    let [Some(decl)] = declarations.as_slice() else {
        return None;
    };
    let ty = session.types().declared_type(symbol)?;
    if session.types().is_indeterminate(ty) {
        return None;
    }
    for property in session.types().type_members(ty).properties {
        let member = session.types().type_of_symbol_at_location(property, *decl);
        if session.types().is_indeterminate(member) {
            return None;
        }
    }
    Some((symbol, ty))
}

fn populate_export_sites(
    session: &mut TsSession<'_>,
    answers: &mut Answers,
    source: FileId,
    facts: &mut ValueFacts,
) {
    // Direct stars locate public names, including erased ones. Only runtime stars propagate gaps.
    let mut direct = vec![source];
    let mut pending = vec![source];
    let mut visited = HashSet::from([source]);
    while let Some(file) = pending.pop() {
        for stmt in session.ast().file_statements(file) {
            if session.read().node_kind(stmt) != K::ExportDeclaration
                || session.ast().node_export_clause(stmt).is_some()
            {
                continue;
            }
            let type_only = session.read().node_is_type_only(stmt);
            let imported = session
                .ast()
                .node_import_export_specifier(stmt)
                .and_then(|spec| session.resolution_of(spec).file)
                .and_then(|path| session.file_for_path(&path));
            if let Some(imported) = imported {
                if file == source {
                    direct.push(imported);
                }
                if !type_only && visited.insert(imported) {
                    pending.push(imported);
                }
            } else if !type_only {
                gap(
                    facts,
                    "value-export",
                    &engine_loc(&session.node_span(stmt)),
                    "Cannot enumerate re-exports".into(),
                );
            }
        }
    }
    populate_module_exports(session, &direct, answers);
}

fn collect_exports(
    session: &mut TsSession<'_>,
    answers: &mut Answers,
    source: FileId,
    target: Option<(SymbolId, TypeId)>,
    facts: &mut ValueFacts,
) {
    populate_export_sites(session, answers, source, facts);
    let symbols: HashMap<_, _> = answers
        .export_symbols(source)
        .iter()
        .map(|&sym| (session.read().symbol_info(sym).name, sym))
        .collect();
    let mut seen = HashSet::new();
    for export in exports_of(session, source, answers) {
        if export.type_only || !seen.insert(export.name.clone()) {
            continue;
        }
        let symbol = symbols.get(&export.name).copied();
        if symbol.is_some_and(|sym| !session.symbols().has_runtime_value(sym)) {
            continue;
        }
        let resolved = symbol.and_then(|sym| answers.alias_cached(sym));
        let declaration = answers
            .value_cached(resolved)
            .filter(|&decl| !export.incomplete && !session.read().node_is_ambient(decl));
        let annotation = declaration
            .and_then(|d| session.ast().node_type_annotation(d))
            .and_then(|node| reference(session, node, target?.0));
        let evidence = target
            .and_then(|(symbol, ty)| {
                classify(session, declaration?, resolved?, symbol, ty, annotation)
            })
            .unwrap_or("unknown");
        let location = engine_loc(&session.node_span(export.node));
        if evidence == "unknown" {
            let name = &export.name;
            let mut gap = limit(
                COMPILER_PROVIDER,
                "value-export",
                format!("Cannot determine the type or declaration of {name}"),
            );
            gap.location = Some(location.clone());
            match annotation.or_else(|| matching::initializer_input(session, declaration?)) {
                Some(Reference::Missing { spec, .. }) => {
                    let at = session.node_span(spec);
                    let module = session
                        .read()
                        .node_literal_text(spec)
                        .unwrap_or_else(|| session.read().node_text(spec));
                    gap.detail = format!(
                        "Missing types for {name} from {module} at {}:{}",
                        at.file, at.line
                    );
                    gap.reason = Some("missing-type-input".into());
                    gap.specifier = Some(module);
                    gap.target_file = Some(at.file);
                }
                Some(Reference::Unresolved(node)) => {
                    let ty = session.read().node_text(node);
                    gap.detail = format!("Cannot resolve {ty} for {name}");
                    gap.reason = Some("unresolved-type".into());
                    gap.specifier = Some(ty);
                }
                _ => gap.reason = Some("unknown-type".into()),
            }
            facts.limits.push(gap);
        }
        facts.items.push(item(
            session,
            "value-export",
            export.name,
            location,
            declaration,
            json!({"match": evidence}),
        ));
    }
}

fn classify(
    session: &mut TsSession<'_>,
    decl: NodeId,
    value: SymbolId,
    symbol: SymbolId,
    target: TypeId,
    annotation: Option<Reference>,
) -> Option<&'static str> {
    if matches!(annotation, Some(Reference::Target)) {
        return Some("annotation");
    }
    let mut satisfies = false;
    let mut expr = session
        .ast()
        .node_variable_initializer(decl)
        .or_else(|| session.ast().node_expression(decl));
    while let Some(node) = expr {
        match session.read().node_kind(node) {
            K::SatisfiesExpression => {
                let annotation = *session.ast().node_children(node).last()?;
                let constraint = session.types().type_at_location(annotation);
                if session.types().is_indeterminate(constraint) {
                    return None;
                }
                satisfies |= matches!(
                    reference(session, annotation, symbol),
                    Some(Reference::Target)
                );
            }
            K::ParenthesizedExpression
            | K::AsExpression
            | K::TypeAssertionExpression
            | K::NonNullExpression => {}
            _ => break,
        }
        expr = session.ast().node_expression(node);
    }
    let ty = session.types().type_of_symbol_at_location(value, decl);
    if session.types().is_indeterminate(ty) {
        return (matches!(
            annotation,
            Some(Reference::Missing {
                via_alias: true,
                ..
            })
        ) && matching::omits_required_key(session, decl, symbol, target))
        .then_some("other");
    }
    if !session.types().is_type_assignable_to(ty, target) {
        return (!satisfies).then_some("other");
    }
    // Structural assignment through an unknown member is not evidence of a match.
    for property in session.types().type_members(target).properties {
        let name = session.read().symbol_info(property).name;
        let Some(actual) = session.types().property_of_type(ty, &name) else {
            continue;
        };
        let part = session.types().type_of_symbol_at_location(actual, decl);
        if session.types().is_indeterminate(part) {
            return None;
        }
    }
    Some(if satisfies { "satisfies" } else { "inferred" })
}

fn gap(facts: &mut ValueFacts, kind: &str, at: &EngineLocation, detail: String) {
    let mut gap = limit(COMPILER_PROVIDER, kind, detail);
    gap.location = Some(at.clone());
    facts.limits.push(gap);
}

fn item(
    session: &mut TsSession<'_>,
    kind: &str,
    name: String,
    location: EngineLocation,
    declaration: Option<NodeId>,
    mut attrs: Value,
) -> EngineEntity {
    if let Some(decl) = declaration {
        let span = session.node_span(decl);
        attrs["identity"] = json!(format!("{}#{}:{}", span.file, span.start, span.end));
        attrs["declaration"] = json!(engine_loc(&span));
    }
    EngineEntity {
        id: format!(
            "typescript:{kind}:{}",
            json!([location, name, attrs.get("index")])
        ),
        provider: COMPILER_PROVIDER.into(),
        kind: kind.into(),
        subkind: None,
        name: Some(name),
        qualified_name: None,
        exported: None,
        location,
        certainty: if declaration.is_some() {
            "compiler"
        } else {
            "syntax"
        }
        .into(),
        text: None,
        attrs: Some(attrs),
    }
}
