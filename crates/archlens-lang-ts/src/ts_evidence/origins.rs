use std::collections::HashSet;

use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SymbolId, SyntaxKind};
use rustc_hash::FxHashSet;

use super::answers::Answers;
use super::dynamic::{DynamicKey, registry_entries};
use super::index::DeclIndex;
use super::sites::Site;

fn signature_identity(session: &TsSession<'_>, index: &DeclIndex, node: NodeId) -> String {
    if !session.read().node_has_body(node)
        && matches!(
            session.read().node_kind(node),
            SyntaxKind::FunctionDeclaration
                | SyntaxKind::MethodDeclaration
                | SyntaxKind::MethodSignature
        )
        && let Some(ref_) = index.declaration_at(node)
    {
        return format!("{}\0{}\0{}", ref_.file, ref_.kind, ref_.qualified_name);
    }
    format!("#node:{}", node.0)
}

pub(super) struct Origin {
    selected: Option<NodeId>,
    target: Option<NodeId>,
    candidates: Option<Vec<NodeId>>,
    reason: Option<&'static str>,
}

impl Origin {
    pub(super) fn selected(&self) -> Option<NodeId> {
        self.selected
    }

    pub(super) fn target(&self) -> Option<NodeId> {
        self.target
    }

    pub(super) fn candidates(&self) -> Option<&[NodeId]> {
        self.candidates.as_deref()
    }

    pub(super) fn reason(&self) -> Option<&'static str> {
        self.reason
    }
}

struct AmbiguousContext {
    origins: Vec<NodeId>,
    alternatives: Vec<NodeId>,
    selected: Option<NodeId>,
    incomplete: bool,
}

fn ambiguous_origin(
    session: &mut TsSession<'_>,
    site: &Site,
    answers: &mut Answers,
    ctx: AmbiguousContext,
    dynamic: Option<&DynamicKey>,
) -> Origin {
    let mut seen = FxHashSet::default();
    let mut candidates = Vec::new();
    for n in ctx.origins.into_iter().chain(ctx.alternatives) {
        if seen.insert(n) {
            candidates.push(n);
        }
    }
    if let Some(sel) = ctx.selected
        && seen.insert(sel)
    {
        candidates.push(sel);
    }
    if let Some(dyn_key) = dynamic {
        for n in registry_entries(session, answers, site.operand(), dyn_key) {
            if seen.insert(n) {
                candidates.push(n);
            }
        }
    }
    let reason = if ctx.incomplete {
        "A declaration is unavailable, so a unique implementation cannot be established."
    } else if dynamic.is_some() {
        "The computed key does not identify a unique implementation."
    } else {
        "Multiple declaration origins are possible at this site."
    };
    Origin {
        selected: ctx.selected,
        target: None,
        candidates: Some(candidates),
        reason: Some(reason),
    }
}

pub(super) fn origin_for(
    session: &mut TsSession<'_>,
    site_idx: usize,
    site: &Site,
    answers: &mut Answers,
    index: &DeclIndex,
    dynamic: Option<&DynamicKey>,
) -> Origin {
    let symbol = answers.target_cached(site_idx);
    let selected = answers.selected_cached(site.node());
    let declarations = answers.declarations(session, symbol);
    let roots: Vec<SymbolId> = symbol
        .map(|s| answers.roots_of(session, s).to_vec())
        .unwrap_or_default();
    let mut inherited = Vec::new();
    for root in &roots {
        inherited.extend(answers.declarations(session, Some(*root)));
    }
    let mut origin_set = FxHashSet::default();
    let mut origins = Vec::new();
    for &n in declarations.iter().chain(inherited.iter()) {
        if origin_set.insert(n) {
            origins.push(n);
        }
    }
    let value = answers.value_opt(session, symbol);
    if let Some(v) = value
        && origin_set.insert(v)
    {
        origins.push(v);
    }

    let alternatives = answers.alternatives_cached(site_idx).to_vec();
    let mixed = alternatives
        .iter()
        .map(|&n| signature_identity(session, index, n))
        .collect::<HashSet<_>>()
        .len()
        > 1;
    let many = roots.len() > 1 && origins.len() > 1;
    let literal = origins.iter().any(|&n| {
        matches!(
            session.read().node_kind(n),
            SyntaxKind::PropertyAssignment | SyntaxKind::ShorthandPropertyAssignment
        )
    });
    let incomplete = answers.is_incomplete(site_idx);
    let ambiguous =
        incomplete || dynamic.is_some() || many || mixed || (literal && origins.len() > 1);
    if ambiguous {
        return ambiguous_origin(
            session,
            site,
            answers,
            AmbiguousContext {
                origins,
                alternatives,
                selected,
                incomplete,
            },
            dynamic,
        );
    }

    let target = declarations
        .iter()
        .copied()
        .find(|&n| session.read().node_has_body(n))
        .or(value)
        .or(selected)
        .or_else(|| declarations.first().copied())
        .or_else(|| inherited.first().copied());

    if site.kind() == "call"
        && let Some(tgt) = target
        && session.read().node_kind(tgt) == SyntaxKind::FunctionType
        && let Some(parent) = session.ast().node_parent(tgt)
        && session.read().node_kind(parent) == SyntaxKind::PropertySignature
        && session.ast().node_type_annotation(parent) == Some(tgt)
    {
        if origins.len() == 1 && origin_set.contains(&parent) {
            return Origin {
                selected,
                target: Some(parent),
                candidates: None,
                reason: None,
            };
        }
        return Origin {
            selected,
            target: Some(tgt),
            candidates: None,
            reason: Some(
                "The selected signature does not establish a unique property declaration.",
            ),
        };
    }

    if let Some(tgt) = target
        && index.declaration_at(tgt).is_none()
        && literal
    {
        return Origin {
            selected,
            target: Some(tgt),
            candidates: Some(origins),
            reason: Some("The object literal property has no named declaration."),
        };
    }

    Origin {
        selected,
        target,
        candidates: None,
        reason: None,
    }
}
