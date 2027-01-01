use std::collections::HashSet;

use archlens_tsrs::TsSession;
use archlens_types::{EngineSnapshot, NodeId, SyntaxKind};
use regex::Regex;
use rustc_hash::{FxHashMap, FxHashSet};

use archlens_types::ts_types::{
    DynamicBoundary, LegacySymbolRef, SymbolObservation, SymbolRelationFact,
};

use super::answers::Answers;
use super::dynamic::dynamic_calls;
use super::index::{DeclIndex, OwnerScope};
use super::legacy::{legacy_pos, legacy_reference, legacy_source};
use super::modules::ModuleResult;
use super::origins::{Origin, origin_for};
use super::paths::key_file_start;
use super::routes::{package_of, route_for, worker_entry};
use super::sites::Site;
use super::syntax::{is_call_or_new, selected_for_legacy};

// ---------------------------------------------------------------------------
// Phase 6: Symbol relations, routes, packages & boundaries (`relations.js` / `legacy-relations.js`)
// ---------------------------------------------------------------------------

pub(super) type SelectedRow = ((String, u32, u32), Option<(String, u32, u32)>);
pub(super) type RelationsParts = (
    Vec<SymbolObservation>,
    Vec<DynamicBoundary>,
    FxHashSet<NodeId>,
    Vec<SymbolRelationFact>,
    Vec<SelectedRow>,
);

pub(super) struct RelationsResult {
    symbol_sites: Vec<SymbolObservation>,
    dynamic_boundaries: Vec<DynamicBoundary>,
    components: FxHashSet<NodeId>,
    symbol_relations: Vec<SymbolRelationFact>,
    selected_rows: Vec<SelectedRow>,
}

impl RelationsResult {
    pub(super) fn into_parts(self) -> RelationsParts {
        (
            self.symbol_sites,
            self.dynamic_boundaries,
            self.components,
            self.symbol_relations,
            self.selected_rows,
        )
    }
}

struct LegacyState<'a> {
    snapshot: &'a EngineSnapshot,
    index: &'a DeclIndex,
    owners: FxHashSet<NodeId>,
    cache: FxHashMap<NodeId, Option<(LegacySymbolRef, bool)>>,
}

impl LegacyState<'_> {
    fn build(
        &mut self,
        session: &mut TsSession<'_>,
        site: &Site,
        origin: &Origin,
        span: &archlens_types::Span,
    ) -> SymbolRelationFact {
        let operand_text = session.read().node_text(site.operand());
        let decl_node = origin.target().map(|t| {
            if session.read().node_kind(site.operand()) == SyntaxKind::SuperKeyword
                && session.read().node_kind(t) == SyntaxKind::ConstructSignature
                && let Some(parent) = session.ast().node_parent(t)
                && session.read().node_kind(parent) == SyntaxKind::InterfaceDeclaration
            {
                parent
            } else {
                t
            }
        });
        let resolved_ref = decl_node
            .and_then(|d| legacy_reference(session, self.snapshot, self.index, &mut self.cache, d));
        let src_ref = legacy_source(
            session,
            self.snapshot,
            self.index,
            &self.owners,
            &mut self.cache,
            site.node(),
            &span.file,
        );
        let (target, external, target_text) = match resolved_ref {
            Some((tref, ext)) => (Some(tref), ext.then_some(true), None),
            None => (None, None, Some(operand_text.clone())),
        };
        SymbolRelationFact {
            source: src_ref,
            kind: site.kind().to_string(),
            evidence: legacy_pos(span),
            operand_text: Some(operand_text),
            target,
            external,
            target_text,
        }
    }

    fn build_intrinsic_jsx(
        &mut self,
        session: &mut TsSession<'_>,
        site: &Site,
        span: &archlens_types::Span,
    ) -> SymbolRelationFact {
        let operand_text = session.read().node_text(site.operand());
        let source = legacy_source(
            session,
            self.snapshot,
            self.index,
            &self.owners,
            &mut self.cache,
            site.node(),
            &span.file,
        );
        SymbolRelationFact {
            source,
            kind: "jsx".to_string(),
            evidence: legacy_pos(span),
            operand_text: Some(operand_text),
            target: None,
            external: None,
            target_text: None,
        }
    }
}

fn build_dynamic_boundary(
    session: &mut TsSession<'_>,
    index: &DeclIndex,
    answers: &mut Answers,
    boundary_re: &Regex,
    site: &Site,
    span: &archlens_types::Span,
) -> Option<DynamicBoundary> {
    let label = session
        .ast()
        .node_expression(site.node())
        .map(|e| session.read().node_text(e))
        .unwrap_or_default();
    if !boundary_re.is_match(&label) {
        return None;
    }
    let is_worker = label == "Worker" || label == "SharedWorker";
    let owner = index.owner_of(session, site.node(), OwnerScope::Declaration);
    let worker_entry =
        is_worker.then(|| worker_entry(session, answers, site.node(), index.source_set()));
    Some(DynamicBoundary {
        span: span.clone(),
        label,
        owner,
        worker_entry,
    })
}

fn build_symbol_site(
    session: &mut TsSession<'_>,
    snapshot: &EngineSnapshot,
    index: &DeclIndex,
    answers: &mut Answers,
    site: &Site,
    origin: &Origin,
    span: archlens_types::Span,
) -> (SymbolObservation, Option<NodeId>) {
    let nk = session.read().node_kind(site.node());
    let operand_text = session.read().node_text(site.operand());
    let owner = index.owner_of(session, site.node(), OwnerScope::Symbol);
    let target_ref = origin
        .target()
        .and_then(|t| index.declaration_at(t).cloned());
    let jsx_component = (site.kind() == "jsx" && !site.intrinsic_jsx() && target_ref.is_some())
        .then(|| origin.target())
        .flatten();
    let external_package = package_of(session, snapshot, answers, site.operand(), origin.target());
    let is_local_binding = origin.reason().is_none()
        && external_package.is_none()
        && (nk == SyntaxKind::ShorthandPropertyAssignment
            || (nk == SyntaxKind::BindingElement
                && session
                    .ast()
                    .node_binding_element_parts(site.node())
                    .is_some_and(|(_, nm, _)| nm == Some(site.operand()))));
    let route_target = origin
        .target()
        .or_else(|| is_local_binding.then_some(site.node()));
    let route = route_for(
        session,
        answers,
        index.source_set(),
        site.operand(),
        route_target,
    );
    let selected_signature = origin.selected().map(|n| session.node_span(n));
    let candidates = origin
        .candidates()
        .map(|cs| cs.iter().map(|&n| session.node_span(n)).collect());

    let obs = SymbolObservation {
        span,
        kind: site.kind().to_string(),
        operand: operand_text,
        text: session.read().node_text(site.node()),
        fingerprint: session.node_semantic_fingerprint(site.node()),
        owner,
        target: target_ref,
        selected_signature,
        candidates,
        reason: origin.reason().map(|s| s.to_string()),
        require_is_shadowed: None,
        external_package,
        route,
    };
    (obs, jsx_component)
}

pub(super) fn collect_relations(
    session: &mut TsSession<'_>,
    snapshot: &EngineSnapshot,
    index: &DeclIndex,
    sites: &[Site],
    answers: &mut Answers,
    modules: &ModuleResult,
    include_intrinsic_jsx: bool,
) -> RelationsResult {
    let boundary_re = Regex::new(
        r"(?:\.|^)(?:postMessage|addEventListener|emit|dispatch|subscribe|autorun|reaction|observe|Worker|SharedWorker)$",
    )
    .expect("valid boundary regex");

    let module_keys: HashSet<String> = modules
        .observations()
        .iter()
        .map(|o| key_file_start(&o.span.file, o.span.start))
        .collect();
    let dynamic = dynamic_calls(session, sites);

    let mut legacy_owners = FxHashSet::default();
    for &node in index.decl_order() {
        if selected_for_legacy(session, node, &legacy_owners) {
            legacy_owners.insert(node);
        }
    }
    let mut legacy = LegacyState {
        snapshot,
        index,
        owners: legacy_owners,
        cache: FxHashMap::default(),
    };

    let mut components = index.jsx_owners().clone();
    let mut symbol_sites = Vec::new();
    let mut dynamic_boundaries = Vec::new();
    let mut symbol_relations = Vec::new();
    let mut selected_rows = Vec::new();

    for (idx, site) in sites.iter().enumerate() {
        let span = session.node_span(site.node());
        let dyn_key = dynamic.get(&idx).cloned();
        let origin = origin_for(session, idx, site, answers, index, dyn_key.as_ref());

        if matches!(site.kind(), "call" | "construct") {
            let sel_span = origin.selected().map(|n| {
                let sp = session.node_span(n);
                (sp.file, sp.start, sp.end)
            });
            selected_rows.push(((span.file.clone(), span.start, span.end), sel_span));
        }

        if site.legacy() && site.kind() != "heritage" {
            symbol_relations.push(legacy.build(session, site, &origin, &span));
        } else if include_intrinsic_jsx && site.intrinsic_jsx() {
            symbol_relations.push(legacy.build_intrinsic_jsx(session, site, &span));
        }

        if !site.review() && (origin.reason().is_none() || origin.target().is_some()) {
            continue;
        }

        if is_call_or_new(session.read().node_kind(site.node()))
            && let Some(boundary) =
                build_dynamic_boundary(session, index, answers, &boundary_re, site, &span)
        {
            dynamic_boundaries.push(boundary);
        }

        let operand_text = session.read().node_text(site.operand());
        let require_call = site.kind() == "call" && operand_text == "require";
        let span_key = key_file_start(&span.file, span.start);
        if require_call && module_keys.contains(&span_key) {
            continue;
        }

        let (mut obs, jsx_component) =
            build_symbol_site(session, snapshot, index, answers, site, &origin, span);
        if let Some(t) = jsx_component {
            components.insert(t);
        }
        obs.require_is_shadowed = (require_call && modules.is_shadowed(&span_key)).then_some(true);
        symbol_sites.push(obs);
    }

    RelationsResult {
        symbol_sites,
        dynamic_boundaries,
        components,
        symbol_relations,
        selected_rows,
    }
}
