use archlens_tsrs::TsSession;
use archlens_types::{FileId, NodeId, SignatureKind, SymbolId, SyntaxKind, TypeId};
use rustc_hash::{FxHashMap, FxHashSet};

use super::index::DeclIndex;
use super::references::access_root;
use super::sites::Site;

// Phase 3: Semantic queries (`semantics.js`)
// ---------------------------------------------------------------------------

#[derive(Default)]
pub(super) struct Answers {
    symbols: FxHashMap<NodeId, Option<SymbolId>>,
    aliases: FxHashMap<SymbolId, Option<SymbolId>>,
    roots: FxHashMap<SymbolId, Vec<SymbolId>>,
    symbol_decls: FxHashMap<SymbolId, Vec<Option<NodeId>>>,
    value_decls: FxHashMap<SymbolId, Option<NodeId>>,
    exports: FxHashMap<FileId, Vec<SymbolId>>,
    targets: FxHashMap<usize, Option<SymbolId>>,
    selected: FxHashMap<NodeId, Option<NodeId>>,
    alternatives: FxHashMap<usize, Vec<NodeId>>,
    incomplete: FxHashSet<usize>,
}

impl Answers {
    pub(super) fn symbol_of(
        &mut self,
        session: &mut TsSession<'_>,
        node: NodeId,
    ) -> Option<SymbolId> {
        if let Some(&cached) = self.symbols.get(&node) {
            return cached;
        }
        let sym = if session.read().node_kind(node) == SyntaxKind::ShorthandPropertyAssignment {
            session.symbols().shorthand_value_symbol(node)
        } else {
            session.symbols().symbol_at_location(node)
        };
        self.symbols.insert(node, sym);
        sym
    }

    pub(super) fn alias_of(
        &mut self,
        session: &mut TsSession<'_>,
        sym: SymbolId,
    ) -> Option<SymbolId> {
        if let Some(&cached) = self.aliases.get(&sym) {
            return cached;
        }
        let resolved = session.symbols().resolve_alias(sym);
        self.aliases.insert(sym, resolved);
        resolved
    }

    pub(super) fn roots_of(&mut self, session: &mut TsSession<'_>, sym: SymbolId) -> &[SymbolId] {
        self.roots
            .entry(sym)
            .or_insert_with(|| session.symbols().root_symbols(sym))
            .as_slice()
    }

    pub(super) fn raw_declarations(
        &mut self,
        session: &mut TsSession<'_>,
        sym: SymbolId,
    ) -> &[Option<NodeId>] {
        self.symbol_decls
            .entry(sym)
            .or_insert_with(|| session.symbols().symbol_declarations(sym))
            .as_slice()
    }

    pub(super) fn declarations(
        &mut self,
        session: &mut TsSession<'_>,
        sym: Option<SymbolId>,
    ) -> Vec<NodeId> {
        let Some(sym) = sym else {
            return Vec::new();
        };
        self.raw_declarations(session, sym)
            .iter()
            .filter_map(|d| *d)
            .collect()
    }

    pub(super) fn declarations_cached(&self, sym: Option<SymbolId>) -> Vec<NodeId> {
        let Some(sym) = sym else {
            return Vec::new();
        };
        self.symbol_decls
            .get(&sym)
            .map(|v| v.iter().filter_map(|d| *d).collect())
            .unwrap_or_default()
    }

    pub(super) fn has_missing_decl_slot(
        &mut self,
        session: &mut TsSession<'_>,
        sym: SymbolId,
    ) -> bool {
        let info = session.read().symbol_info(sym);
        if info.has_value_declaration && self.value_of(session, sym).is_none() {
            return true;
        }
        self.raw_declarations(session, sym)
            .iter()
            .any(|d| d.is_none())
    }

    pub(super) fn value_of(
        &mut self,
        session: &mut TsSession<'_>,
        sym: SymbolId,
    ) -> Option<NodeId> {
        if let Some(&cached) = self.value_decls.get(&sym) {
            return cached;
        }
        let val = session.symbols().value_declaration(sym);
        self.value_decls.insert(sym, val);
        val
    }

    pub(super) fn value_opt(
        &mut self,
        session: &mut TsSession<'_>,
        sym: Option<SymbolId>,
    ) -> Option<NodeId> {
        self.value_of(session, sym?)
    }

    pub(super) fn value_cached(&self, sym: Option<SymbolId>) -> Option<NodeId> {
        self.value_decls.get(&sym?).copied().flatten()
    }

    pub(super) fn selected_of(
        &mut self,
        session: &mut TsSession<'_>,
        call: NodeId,
    ) -> Option<NodeId> {
        if let Some(&cached) = self.selected.get(&call) {
            return cached;
        }
        let resolved = session.symbols().resolved_signature(call);
        let node = resolved.and_then(|sig| session.symbols().signature_declaration(sig));
        self.selected.insert(call, node);
        node
    }
    pub(super) fn target_cached(&self, site_idx: usize) -> Option<SymbolId> {
        self.targets.get(&site_idx).copied().flatten()
    }

    pub(super) fn selected_cached(&self, call: NodeId) -> Option<NodeId> {
        self.selected.get(&call).copied().flatten()
    }

    pub(super) fn alternatives_cached(&self, site_idx: usize) -> &[NodeId] {
        self.alternatives
            .get(&site_idx)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    pub(super) fn is_incomplete(&self, site_idx: usize) -> bool {
        self.incomplete.contains(&site_idx)
    }

    pub(super) fn export_symbols(&self, file: FileId) -> &[SymbolId] {
        self.exports.get(&file).map(Vec::as_slice).unwrap_or(&[])
    }

    pub(super) fn exports_cached(&self, file: FileId) -> Option<&[SymbolId]> {
        self.exports.get(&file).map(Vec::as_slice)
    }

    pub(super) fn alias_cached(&self, sym: SymbolId) -> Option<SymbolId> {
        self.aliases.get(&sym).copied().flatten()
    }

    pub(super) fn raw_declaration_count(&self, sym: SymbolId) -> usize {
        self.symbol_decls.get(&sym).map_or(0, Vec::len)
    }
}

pub(super) fn populate_module_exports(
    session: &mut TsSession<'_>,
    files: &[FileId],
    answers: &mut Answers,
) {
    for &file in files {
        let module_symbol = session.symbols().module_symbol(file);
        let exps = module_symbol
            .map(|sym| session.symbols().exports_of_module(sym))
            .unwrap_or_default();
        for &exp in &exps {
            answers.alias_of(session, exp);
            answers.raw_declarations(session, exp);
            answers.value_of(session, exp);
            if let Some(resolved) = answers.aliases.get(&exp).copied().flatten() {
                answers.raw_declarations(session, resolved);
                answers.value_of(session, resolved);
            }
        }
        answers.exports.insert(file, exps);
    }
}

fn query_site(
    session: &mut TsSession<'_>,
    answers: &mut Answers,
    prop_cache: &mut FxHashMap<(TypeId, String), Option<SymbolId>>,
    alternatives: &mut FxHashMap<(TypeId, SignatureKind), (Vec<NodeId>, bool)>,
    idx: usize,
    site: &Site,
) -> Option<(usize, (TypeId, SignatureKind))> {
    answers.symbol_of(session, site.operand());
    let root = access_root(session, site.operand());
    answers.symbol_of(session, root);

    let prop_sym = if let Some((source, key)) = site.property_parts() {
        let ty = session.types().type_at_location(source);
        let cache_key = (ty, key.to_string());
        if let Some(&cached) = prop_cache.get(&cache_key) {
            cached
        } else {
            let definite = session.types().non_nullable_type(ty);
            let sym = session.types().property_of_type(definite, key);
            prop_cache.insert(cache_key, sym);
            sym
        }
    } else {
        None
    };

    let raw = prop_sym.or_else(|| answers.symbols.get(&site.operand()).copied().flatten());
    let target = raw.and_then(|s| answers.alias_of(session, s));
    answers.targets.insert(idx, target);
    if let Some(t) = target {
        answers.roots_of(session, t);
        let roots: Vec<SymbolId> = answers.roots.get(&t).cloned().unwrap_or_default();
        for r in roots {
            answers.raw_declarations(session, r);
            answers.value_of(session, r);
        }
        answers.raw_declarations(session, t);
        answers.value_of(session, t);
    }
    if let Some(r) = raw {
        answers.raw_declarations(session, r);
        answers.value_of(session, r);
    }

    // Check partial / missing declaration slots
    let mut partial = raw.is_some_and(|r| answers.has_missing_decl_slot(session, r));
    if let Some(t) = target {
        partial |= answers.has_missing_decl_slot(session, t);
        let roots: Vec<SymbolId> = answers.roots.get(&t).cloned().unwrap_or_default();
        for r in roots {
            partial |= answers.has_missing_decl_slot(session, r);
        }
    }
    if partial {
        answers.incomplete.insert(idx);
    }

    if !matches!(site.kind(), "call" | "construct") {
        return None;
    }
    let sig_kind = if site.kind() == "construct" {
        SignatureKind::Construct
    } else {
        SignatureKind::Call
    };
    let selected = answers.selected_of(session, site.node());
    let has_declaration = if selected.is_none() {
        let resolved = session.symbols().resolved_signature(site.node());
        resolved.is_some_and(|sig| session.read().signature_has_declaration(sig))
    } else {
        false
    };
    if has_declaration {
        answers.incomplete.insert(idx);
    }
    let ty = session.types().type_at_location(site.operand());
    let element = session.read().node_kind(site.operand()) == SyntaxKind::ElementAccessExpression;
    if element || session.read().type_is_union(ty) {
        alternatives
            .entry((ty, sig_kind))
            .or_insert_with(|| session.symbols().signature_alternatives(ty, sig_kind));
    }
    Some((idx, (ty, sig_kind)))
}

pub(super) fn query_sites(
    session: &mut TsSession<'_>,
    index: &DeclIndex,
    sites: &[Site],
) -> Answers {
    let mut answers = Answers::default();
    populate_module_exports(session, index.sources(), &mut answers);

    let mut prop_cache: FxHashMap<(TypeId, String), Option<SymbolId>> = FxHashMap::default();
    let mut alternatives: FxHashMap<(TypeId, SignatureKind), (Vec<NodeId>, bool)> =
        FxHashMap::default();
    let mut calls = Vec::new();

    for (idx, site) in sites.iter().enumerate() {
        if let Some(call) = query_site(
            session,
            &mut answers,
            &mut prop_cache,
            &mut alternatives,
            idx,
            site,
        ) {
            calls.push(call);
        }
    }

    // As arch-engine does, every site of one operand type and kind answers from the same
    // alternatives, whether or not it asked for them itself.
    for (idx, key) in calls {
        if let Some((declarations, missing)) = alternatives.get(&key) {
            answers.alternatives.insert(idx, declarations.clone());
            if *missing {
                answers.incomplete.insert(idx);
            }
        }
    }

    answers
}

// ---------------------------------------------------------------------------
