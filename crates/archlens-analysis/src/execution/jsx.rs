use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};
use indexmap::IndexSet;

use super::effects::{Effects, EvalFn};
use super::entries;
use super::event_kind::EventKind;
use super::invocation::Invocation;
use super::syntax::{is_dom_event_prop, is_expression_kind, is_lower_ascii_ident};

pub(super) fn evaluate_jsx_opening(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    opening: NodeId,
    invocation: &Invocation,
    depth: usize,
    evaluate: EvalFn,
) -> IndexSet<String> {
    let Some(tag_name) = session.ast().node_jsx_tag_name(opening) else {
        return IndexSet::new();
    };
    let intrinsic = session.read().node_kind(tag_name) == SyntaxKind::Identifier
        && session
            .read()
            .node_literal_text(tag_name)
            .is_some_and(|text| is_lower_ascii_ident(&text));
    let mut values = IndexSet::new();
    for child in session.ast().node_children(opening) {
        if session.read().node_kind(child) != SyntaxKind::JsxAttributes {
            continue;
        }
        for property in session.ast().node_children(child) {
            match session.read().node_kind(property) {
                SyntaxKind::JsxSpreadAttribute => {
                    if let Some(expression) = session.ast().node_children(property).first().copied()
                    {
                        values.extend(evaluate(
                            effects,
                            session,
                            Some(expression),
                            invocation,
                            depth + 1,
                        ));
                    }
                }
                SyntaxKind::JsxAttribute => {
                    let children = session.ast().node_children(property);
                    if children.len() < 2 {
                        continue;
                    }
                    let incoming =
                        evaluate(effects, session, Some(children[1]), invocation, depth + 1);
                    if intrinsic && effects.controller.react_preset() {
                        let name =
                            if session.read().node_kind(children[0]) == SyntaxKind::Identifier {
                                session
                                    .read()
                                    .node_literal_text(children[0])
                                    .unwrap_or_else(|| session.read().node_text(children[0]))
                            } else {
                                session.read().node_text(children[0])
                            };
                        if is_dom_event_prop(&name) {
                            schedule_dom_prop(
                                effects, session, property, &name, &incoming, invocation,
                            );
                        }
                    }
                    values.extend(incoming);
                }
                _ => {}
            }
        }
    }
    if !intrinsic {
        let ambiguous = effects
            .index
            .symbol_site(session, opening, "jsx")
            .is_some_and(|site| site.target.is_none() && site.reason.is_some());
        if !ambiguous {
            let declaration = super::syntax::local_declaration_of(session, tag_name);
            if let Some(target) = effects.index.proc_for_declaration(session, declaration) {
                let empty = IndexSet::new();
                entries::invoke(
                    effects.controller,
                    effects.round,
                    effects.index,
                    effects.values,
                    effects.bindings,
                    session,
                    entries::InvokeRequest {
                        target: &target,
                        args: &[],
                        invocation,
                        node: opening,
                        via: "call",
                        this_arg: &empty,
                        trigger: "local call",
                        policy: false,
                    },
                );
            }
        }
    }
    values
}

fn schedule_dom_prop(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    property: NodeId,
    name: &str,
    values: &IndexSet<String>,
    invocation: &Invocation,
) {
    let trigger = format!("preset react: React DOM prop {name}");
    let procedures: Vec<String> = values
        .iter()
        .filter_map(|id| effects.values.value_procedure(id))
        .collect();
    for procedure in procedures {
        entries::invoke(
            effects.controller,
            effects.round,
            effects.index,
            effects.values,
            effects.bindings,
            session,
            entries::InvokeRequest {
                target: &procedure,
                args: &[],
                invocation,
                node: property,
                via: "callback",
                this_arg: &IndexSet::new(),
                trigger: &trigger,
                policy: true,
            },
        );
        let owner_start = effects
            .index
            .procedure(&invocation.procedure)
            .map(|owner| session.node_span(owner.node).start)
            .unwrap_or(0);
        effects.events.insert(
            session,
            invocation,
            owner_start,
            property,
            EventKind::Schedule(
                procedure,
                format!("Configured callback contract: {trigger}"),
            ),
            effects.round,
        );
    }
}

pub(super) fn evaluate_jsx(
    effects: &mut Effects<'_>,
    session: &mut TsSession<'_>,
    node: NodeId,
    invocation: &Invocation,
    depth: usize,
    evaluate: EvalFn,
) -> IndexSet<String> {
    let mut values = IndexSet::new();
    match session.read().node_kind(node) {
        SyntaxKind::JsxElement => {
            for child in session.ast().node_children(node) {
                let kind = session.read().node_kind(child);
                if kind == SyntaxKind::JsxOpeningElement {
                    values.extend(evaluate_jsx_opening(
                        effects, session, child, invocation, depth, evaluate,
                    ));
                } else if kind != SyntaxKind::JsxClosingElement && is_expression_kind(kind) {
                    values.extend(evaluate(
                        effects,
                        session,
                        Some(child),
                        invocation,
                        depth + 1,
                    ));
                }
            }
        }
        SyntaxKind::JsxSelfClosingElement | SyntaxKind::JsxOpeningElement => {
            values.extend(evaluate_jsx_opening(
                effects, session, node, invocation, depth, evaluate,
            ));
        }
        SyntaxKind::JsxFragment => {
            for child in session.ast().node_children(node) {
                if is_expression_kind(session.read().node_kind(child)) {
                    values.extend(evaluate(
                        effects,
                        session,
                        Some(child),
                        invocation,
                        depth + 1,
                    ));
                }
            }
        }
        _ => {}
    }
    values
}
