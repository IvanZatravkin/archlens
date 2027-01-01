use super::*;
use crate::ts_evidence::dynamic::library_input;
use archlens_types::DeclListKind;

pub(super) fn collect(
    session: &mut TsSession<'_>,
    answers: &mut Answers,
    file: FileId,
    name: &str,
    facts: &mut ValueFacts,
) {
    let mut declarations = Vec::new();
    for statement in session.ast().file_statements(file) {
        if session.read().node_kind(statement) != K::VariableStatement {
            continue;
        }
        for decl in session.ast().node_variable_declarations(statement) {
            if session
                .ast()
                .node_declaration_name(decl)
                .and_then(|node| session.read().node_literal_text(node))
                .as_deref()
                == Some(name)
            {
                declarations.push(decl);
            }
        }
    }
    let [decl] = declarations.as_slice() else {
        let root = session.ast().file_root_node(file);
        gap(
            facts,
            "list-entry",
            &engine_loc(&session.node_span(root)),
            format!(
                "Expected one top-level {name}, found {}",
                declarations.len()
            ),
        );
        return;
    };
    let Some(list) = session
        .ast()
        .node_variable_initializer(*decl)
        .and_then(|init| literal(session, answers, init))
    else {
        gap(
            facts,
            "list-entry",
            &engine_loc(&session.node_span(*decl)),
            format!("Cannot read {name} as an array or object literal"),
        );
        return;
    };

    let object = session.read().node_kind(list) == K::ObjectLiteralExpression;
    let mut expansion = Expansion {
        slots: Vec::new(),
        remaining: 16_384,
        text: 4_194_304,
        path: Vec::new(),
    };
    expansion.expand(session, answers, list);
    // A later dynamic property can replace earlier keys, never later ones.
    let mut keys = HashSet::new();
    let mut dynamic = false;
    for (index, (slot, path)) in expansion.slots.into_iter().enumerate().rev() {
        let mut attrs = json!({"index": index});
        let kind = session.read().node_kind(slot);
        let mut value = Some(slot);
        let mut reason = None;
        if object {
            let key = session
                .ast()
                .node_declaration_name(slot)
                .and_then(|n| session.read().node_literal_text(n));
            if let Some(key) = key {
                if dynamic || !keys.insert(key.clone()) {
                    reason = Some("Object key may be overwritten");
                } else if kind == K::PropertyAssignment && key != "__proto__" {
                    value = session.ast().node_variable_initializer(slot);
                } else if kind != K::ShorthandPropertyAssignment {
                    reason = Some("Unsupported object property");
                }
                attrs["key"] = json!(key);
            } else {
                dynamic = true;
                reason = Some("Unresolved spread or computed object key");
            }
        } else if kind == K::SpreadElement {
            reason = Some("Unresolved array spread");
        }
        let at = value.unwrap_or(slot);
        let decl = if reason.is_none() {
            value.and_then(|v| binding(session, answers, v))
        } else {
            None
        };
        let location = if let Some(outer) = path.first() {
            attrs["entry"] = json!(engine_loc(&session.node_span(slot)));
            attrs["spreads"] = Value::Array(
                path.iter()
                    .map(|spread| spread_attrs(session, spread.site, spread.decl))
                    .collect(),
            );
            engine_loc(&session.node_span(outer.site))
        } else {
            engine_loc(&session.node_span(at))
        };
        if decl.is_none() {
            let detail = reason.unwrap_or("Cannot resolve a runtime value declaration");
            gap(
                facts,
                "list-entry",
                &location,
                format!("{name}[{index}]: {detail}"),
            );
        }
        let text = session.read().node_text(at);
        facts
            .items
            .push(item(session, "list-entry", text, location, decl, attrs));
    }
    facts.items.reverse();
    facts.limits.reverse();
}

#[derive(Clone)]
struct Spread {
    list: NodeId,
    site: NodeId,
    decl: Option<NodeId>,
}

struct Expansion {
    slots: Vec<(NodeId, Vec<Spread>)>,
    remaining: usize,
    text: u32,
    path: Vec<Spread>,
}

impl Expansion {
    fn expand(&mut self, session: &mut TsSession<'_>, answers: &mut Answers, list: NodeId) -> bool {
        let kind = session.read().node_kind(list);
        let slots = if kind == K::ObjectLiteralExpression {
            session.ast().node_object_literal_properties(list)
        } else {
            session.ast().node_children(list)
        };
        // Bound repeated syntax and provenance even for a diamond of empty spreads.
        // A refused expansion keeps the original spread as an unresolved slot.
        if !self.path.is_empty() {
            let span = session.node_span(list);
            let cost = (1 + slots.len()) * self.path.len();
            let units = span.end.saturating_sub(span.start);
            if cost > self.remaining || units > self.text {
                self.remaining = 0;
                return false;
            }
            self.remaining -= cost;
            self.text -= units;
        }
        for slot in slots {
            if matches!(
                session.read().node_kind(slot),
                K::SpreadAssignment | K::SpreadElement
            ) && self.remaining > 0
                && self.path.len() < 32
                && let Some((source, decl)) = spread_source(session, answers, slot)
                && session.read().node_kind(source) == kind
                && source != list
                && !self.path.iter().any(|spread| spread.list == source)
            {
                self.path.push(Spread {
                    list,
                    site: slot,
                    decl,
                });
                let expanded = self.expand(session, answers, source);
                self.path.pop();
                if expanded {
                    continue;
                }
            }
            self.slots.push((slot, self.path.clone()));
        }
        true
    }
}

fn spread_source(
    session: &mut TsSession<'_>,
    answers: &mut Answers,
    slot: NodeId,
) -> Option<(NodeId, Option<NodeId>)> {
    let mut expr = *session.ast().node_children(slot).first()?;
    let mut decl = None;
    let mut seen = HashSet::new();
    while seen.len() < 32 && seen.insert(expr) {
        if let Some(list) = literal(session, answers, expr) {
            return Some((list, decl));
        }
        let source = binding(session, answers, expr)?;
        let parent = session.ast().node_parent(source)?;
        if session.read().node_decl_list_kind(parent) != Some(DeclListKind::Const) {
            return None;
        }
        expr = session.ast().node_variable_initializer(source)?;
        decl = Some(source);
    }
    None
}

fn spread_attrs(session: &mut TsSession<'_>, site: NodeId, decl: Option<NodeId>) -> Value {
    let mut attrs = json!({"location":engine_loc(&session.node_span(site))});
    if let Some(decl) = decl {
        attrs["declaration"] = json!(engine_loc(&session.node_span(decl)));
        attrs["name"] = json!(
            session
                .ast()
                .node_declaration_name(decl)
                .and_then(|name| session.read().node_literal_text(name))
        );
    }
    attrs
}

fn literal(session: &mut TsSession<'_>, answers: &mut Answers, init: NodeId) -> Option<NodeId> {
    let mut node = operand_of(session, init);
    if session.read().node_kind(node) == K::CallExpression {
        let callee = session.ast().node_expression(node)?;
        if session.read().node_kind(callee) != K::PropertyAccessExpression {
            return None;
        }
        let root = session.ast().node_expression(callee)?;
        if session.read().node_literal_text(root).as_deref() != Some("Object") {
            return None;
        }
        let object = answers.symbol_of(session, root)?;
        let decl = answers.value_of(session, object)?;
        let source = session.ast().node_file(decl)?;
        if !session.is_library_file(source) {
            return None;
        }
        let input = library_input(session, answers, node, "freeze")?;
        node = operand_of(session, input);
    }
    matches!(
        session.read().node_kind(node),
        K::ArrayLiteralExpression | K::ObjectLiteralExpression
    )
    .then_some(node)
}

fn binding(session: &mut TsSession<'_>, answers: &mut Answers, value: NodeId) -> Option<NodeId> {
    let node = operand_of(session, value);
    let reference = match session.read().node_kind(node) {
        K::Identifier | K::ShorthandPropertyAssignment => node,
        K::PropertyAccessExpression if !session.read().node_has_question_dot(node) => {
            let object = session.ast().node_expression(node)?;
            if session.read().node_kind(object) != K::Identifier {
                return None;
            }
            let symbol = answers.symbol_of(session, object)?;
            // A member declaration alone can be shared by unrelated instances.
            let [Some(decl)] = answers.raw_declarations(session, symbol) else {
                return None;
            };
            if session.read().node_kind(*decl) != K::NamespaceImport
                || !session.symbols().has_runtime_value(symbol)
            {
                return None;
            }
            session.ast().node_property_access_name(node)?
        }
        _ => return None,
    };
    let symbol = answers.symbol_of(session, reference)?;
    if !session.symbols().has_runtime_value(symbol) {
        return None;
    }
    let target = answers.alias_of(session, symbol)?;
    let decl = answers.value_of(session, target)?;
    if session.read().node_is_ambient(decl)
        || matches!(
            session.read().node_kind(decl),
            K::PropertySignature | K::PropertyAssignment | K::ShorthandPropertyAssignment
        )
    {
        return None;
    }
    Some(decl)
}
