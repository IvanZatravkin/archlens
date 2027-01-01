use std::collections::HashSet;

use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SymbolId, SyntaxKind};
use rustc_hash::{FxHashMap, FxHashSet};

use super::answers::Answers;
use super::references::{literal_key, operand_of};
use super::sites::Site;
use super::syntax::is_accessor_kind;

// Phase 4: Dynamic calls & origin resolution (`origins.js`)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub(super) struct DynamicKey {
    /// `None` means unconstrained computed key; `Some(names)` means finite literal union.
    names: Option<HashSet<String>>,
}

pub(super) fn dynamic_calls(
    session: &mut TsSession<'_>,
    sites: &[Site],
) -> FxHashMap<usize, DynamicKey> {
    let mut dynamic = FxHashMap::default();
    for (idx, site) in sites.iter().enumerate() {
        if !matches!(site.kind(), "call" | "construct") {
            continue;
        }
        if session.read().node_kind(site.operand()) != SyntaxKind::ElementAccessExpression
            || literal_key(session, site.operand()).is_some()
        {
            continue;
        }
        let Some(arg) = session.ast().node_element_access_arg(site.operand()) else {
            continue;
        };
        let ty = session.types().type_at_location(arg);
        if session.read().type_literal_value(ty).is_some() {
            continue;
        }
        let group = session.types().type_group(ty);
        if group.is_union {
            let mut names = HashSet::new();
            let mut all_lit = !group.constituents.is_empty();
            for part in group.constituents {
                if let Some(val) = session.read().type_literal_value(part) {
                    names.insert(val);
                } else {
                    all_lit = false;
                    break;
                }
            }
            if all_lit {
                dynamic.insert(idx, DynamicKey { names: Some(names) });
                continue;
            }
        }
        dynamic.insert(idx, DynamicKey { names: None });
    }
    dynamic
}

fn initializer_of(
    session: &mut TsSession<'_>,
    answers: &mut Answers,
    input: NodeId,
) -> Option<NodeId> {
    let mut seen: FxHashSet<NodeId> = FxHashSet::default();
    let mut node = operand_of(session, input);
    while seen.insert(node) {
        let k = session.read().node_kind(node);
        if k.is_function_like()
            || matches!(
                k,
                SyntaxKind::ObjectLiteralExpression | SyntaxKind::CallExpression
            )
        {
            return Some(node);
        }
        if matches!(
            k,
            SyntaxKind::VariableDeclaration
                | SyntaxKind::PropertyAssignment
                | SyntaxKind::PropertyDeclaration
        ) {
            let init = session.ast().node_variable_initializer(node)?;
            node = operand_of(session, init);
            continue;
        }
        let sym = answers.symbol_of(session, node)?;
        let aliased = answers.alias_of(session, sym)?;
        let val = answers.value_of(session, aliased)?;
        node = val;
    }
    None
}

pub(super) fn library_input(
    session: &mut TsSession<'_>,
    answers: &mut Answers,
    call: NodeId,
    method: &str,
) -> Option<NodeId> {
    if session.read().node_kind(call) != SyntaxKind::CallExpression {
        return None;
    }
    let sig = answers.selected_of(session, call)?;
    if session.read().node_kind(sig) != SyntaxKind::MethodSignature {
        return None;
    }
    let name_node = session.ast().node_declaration_name(sig)?;
    if session.read().node_kind(name_node) != SyntaxKind::Identifier
        || session.read().node_literal_text(name_node).as_deref() != Some(method)
    {
        return None;
    }
    let parent = session.ast().node_parent(sig)?;
    if session.read().node_kind(parent) != SyntaxKind::InterfaceDeclaration {
        return None;
    }
    let sig_file = session.ast().node_file(sig)?;
    if !session.is_library_file(sig_file) {
        return None;
    }
    let owner_name = session
        .ast()
        .node_declaration_name(parent)
        .and_then(|n| session.read().node_literal_text(n))?;
    let owner_ok = if method == "flatMap" {
        owner_name == "Array" || owner_name == "ReadonlyArray"
    } else {
        owner_name == "ObjectConstructor"
    };
    if !owner_ok {
        return None;
    }
    session.ast().node_call_arguments(call).first().copied()
}

fn mapper_result(session: &mut TsSession<'_>, callback: NodeId) -> Option<NodeId> {
    if !session.read().node_is_function_like(callback) {
        return None;
    }
    let body = session.ast().node_body(callback)?;
    if session.read().node_kind(body) != SyntaxKind::Block {
        return Some(body);
    }
    let children = session.ast().node_children(body);
    if children.len() == 1 && session.read().node_kind(children[0]) == SyntaxKind::ReturnStatement {
        return session.ast().node_expression(children[0]);
    }
    None
}

pub(super) fn registry_entries(
    session: &mut TsSession<'_>,
    answers: &mut Answers,
    operand: NodeId,
    key: &DynamicKey,
) -> Vec<NodeId> {
    if session.read().node_kind(operand) != SyntaxKind::ElementAccessExpression {
        return Vec::new();
    }
    let Some(expr) = session.ast().node_expression(operand) else {
        return Vec::new();
    };
    let Some(registry) = initializer_of(session, answers, expr) else {
        return Vec::new();
    };
    if session.read().node_kind(registry) == SyntaxKind::ObjectLiteralExpression {
        return literal_entries(session, answers, registry, key);
    }
    let Some(rows) = library_input(session, answers, registry, "fromEntries") else {
        return Vec::new();
    };
    let Some(mut pairs) = initializer_of(session, answers, rows) else {
        return Vec::new();
    };
    if let Some(mapper) = library_input(session, answers, pairs, "flatMap") {
        let Some(cb) = initializer_of(session, answers, mapper) else {
            return Vec::new();
        };
        let Some(result) = mapper_result(session, cb) else {
            return Vec::new();
        };
        let Some(next_pairs) = initializer_of(session, answers, result) else {
            return Vec::new();
        };
        pairs = next_pairs;
    }
    let Some(input) = library_input(session, answers, pairs, "entries") else {
        return Vec::new();
    };
    let source = operand_of(session, input);
    let mut candidates = vec![source];
    if let Some(raw) = answers.symbol_of(session, source)
        && let Some(symbol) = answers.alias_of(session, raw)
    {
        candidates.extend(answers.declarations(session, Some(symbol)));
        let roots: Vec<SymbolId> = answers.roots_of(session, symbol).to_vec();
        for root in roots {
            candidates.extend(answers.declarations(session, Some(root)));
        }
    }
    let mut seen_dicts = FxHashSet::default();
    let mut dictionaries = Vec::new();
    for cand in candidates {
        if let Some(val) = initializer_of(session, answers, cand)
            && session.read().node_kind(val) == SyntaxKind::ObjectLiteralExpression
            && seen_dicts.insert(val)
        {
            dictionaries.push(val);
        }
    }
    let mut out = Vec::new();
    for dict in dictionaries {
        out.extend(literal_entries(session, answers, dict, key));
    }
    out
}

fn literal_entries(
    session: &mut TsSession<'_>,
    answers: &mut Answers,
    object: NodeId,
    key: &DynamicKey,
) -> Vec<NodeId> {
    let mut pending = session.ast().node_object_literal_properties(object);
    let mut seen_objs = FxHashSet::default();
    seen_objs.insert(object);
    let mut assigned = HashSet::new();
    let mut nodes = Vec::new();

    // Read right to left so a later explicit key overrides an earlier spread.
    while let Some(property) = pending.pop() {
        if session.read().node_kind(property) == SyntaxKind::SpreadAssignment {
            if let Some(expr) = session.ast().node_expression(property)
                && let Some(spread) = initializer_of(session, answers, expr)
                && session.read().node_kind(spread) == SyntaxKind::ObjectLiteralExpression
                && seen_objs.insert(spread)
            {
                pending.extend(session.ast().node_object_literal_properties(spread));
            }
            continue;
        }
        if let Some(raw_name) = session.ast().node_declaration_name(property) {
            let is_computed =
                session.read().node_kind(raw_name) == SyntaxKind::ComputedPropertyName;
            let name_node = if is_computed {
                session
                    .ast()
                    .node_children(raw_name)
                    .first()
                    .copied()
                    .map(|c| operand_of(session, c))
                    .unwrap_or(raw_name)
            } else {
                raw_name
            };
            let nk = session.read().node_kind(name_node);
            if (!is_computed && nk == SyntaxKind::Identifier)
                || nk.is_string_literal_like()
                || nk == SyntaxKind::NumericLiteral
            {
                let text = session
                    .read()
                    .node_literal_text(name_node)
                    .unwrap_or_else(|| session.read().node_text(name_node));
                if assigned.contains(&text) {
                    continue;
                }
                if let Some(ref allowed) = key.names
                    && !allowed.contains(&text)
                {
                    continue;
                }
                assigned.insert(text);
            }
        }
        if let Some(entry) = initializer_of(session, answers, property) {
            let ek = session.read().node_kind(entry);
            if ek.is_function_like() && !is_accessor_kind(ek) {
                nodes.push(entry);
            }
        }
    }
    nodes
}
