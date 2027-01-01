//! Port of `src/report/ts-type-walk.ts`.

mod imports;

use std::collections::{HashMap, HashSet};

use archlens_tsrs::TsSession;
use archlens_types::{FileId, NodeId, SymbolId, SyntaxKind, TypeId};
use indexmap::IndexSet;

const MAX_TYPE_WALK_DEPTH: usize = 4;
const MAX_TYPE_WALK_NODES: usize = 500;

// @topic ts-compiler-adapter
/// A declared type the walk starts from.
#[derive(Clone, Copy, Debug)]
pub struct TypeRoot {
    pub ty: TypeId,
    pub file: FileId,
    pub declaration: NodeId,
}

// @topic ts-compiler-adapter
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UncertaintyReason {
    UnresolvedType,
    UnresolvedImport,
}

impl UncertaintyReason {
    pub fn as_str(self) -> &'static str {
        match self {
            UncertaintyReason::UnresolvedType => "unresolved-type",
            UncertaintyReason::UnresolvedImport => "unresolved-import",
        }
    }
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Uncertainty {
    pub reason: UncertaintyReason,
    pub detail: String,
}

// Reduced types can omit the base of an interface or the missing symbol beneath `keyof`.
// Follow type-position syntax as well as the type graph without walking runtime bodies.
struct TypeWalker<'s, 'a> {
    session: &'s mut TsSession<'a>,
    visited_types: HashSet<TypeId>,
    visited_decls: HashSet<NodeId>,
    reachable: IndexSet<String>,
    direct: IndexSet<String>,
    by_file: HashMap<FileId, IndexSet<String>>,
    reached_any_or_budget: bool,
    incomplete: bool,
}

impl<'s, 'a> TypeWalker<'s, 'a> {
    fn new(session: &'s mut TsSession<'a>) -> Self {
        Self {
            session,
            visited_types: HashSet::new(),
            visited_decls: HashSet::new(),
            reachable: IndexSet::new(),
            direct: IndexSet::new(),
            by_file: HashMap::new(),
            reached_any_or_budget: false,
            incomplete: false,
        }
    }

    fn over_budget(&mut self, depth: usize) -> bool {
        if depth <= MAX_TYPE_WALK_DEPTH
            && self.visited_types.len() + self.visited_decls.len() < MAX_TYPE_WALK_NODES
        {
            return false;
        }
        self.reached_any_or_budget = true;
        true
    }

    fn declarations(&mut self, symbols: &[SymbolId]) -> Vec<Vec<NodeId>> {
        symbols
            .iter()
            .map(|&sym| {
                let raw = self.session.symbols().symbol_declarations(sym);
                let mut out = Vec::with_capacity(raw.len());
                for item in raw {
                    if let Some(node) = item {
                        out.push(node);
                    } else {
                        self.incomplete = true;
                    }
                }
                out
            })
            .collect()
    }

    fn first_identifier(&mut self, node: NodeId) -> Option<NodeId> {
        if self.session.read().node_kind(node) == SyntaxKind::Identifier {
            return Some(node);
        }
        let children = self.session.ast().node_children(node);
        for child in children {
            if let Some(found) = self.first_identifier(child) {
                return Some(found);
            }
        }
        None
    }

    fn user(&mut self, node: NodeId) -> bool {
        let file = self.session.ast().node_file(node);
        file.is_some_and(|f| !self.session.is_library_file(f))
    }

    fn walk_decl_subtree(&mut self, node: NodeId, sites: &mut Vec<(NodeId, NodeId)>) {
        let kind = self.session.read().node_kind(node);
        if matches!(
            kind,
            SyntaxKind::Block | SyntaxKind::ArrowFunction | SyntaxKind::FunctionExpression
        ) {
            return;
        }
        // Inline imports have no local alias to trace after `keyof` reduces their type.
        let import_specifier = if kind == SyntaxKind::ImportType {
            self.session.ast().node_import_export_specifier(node)
        } else {
            None
        };
        if let Some(lit) = import_specifier {
            imports::check_module(
                self.session,
                lit,
                &mut self.reachable,
                &mut self.direct,
                &mut self.by_file,
            );
        }
        if matches!(
            kind,
            SyntaxKind::TypeReference
                | SyntaxKind::ExpressionWithTypeArguments
                | SyntaxKind::TypeQuery
        ) && let Some(name) = self.first_identifier(node)
        {
            sites.push((node, name));
        }
        let children = self.session.ast().node_children(node);
        for child in children {
            self.walk_decl_subtree(child, sites);
        }
    }

    fn visit_declaration(&mut self, decl: NodeId, depth: usize) {
        if !self.user(decl) || self.visited_decls.contains(&decl) || self.over_budget(depth) {
            return;
        }
        self.visited_decls.insert(decl);
        let file = self.session.ast().node_file(decl);
        if let Some(file) = file {
            imports::record(self.session, file, &mut self.reachable, &mut self.by_file);
        }
        let mut sites: Vec<(NodeId, NodeId)> = Vec::new();
        let children = self.session.ast().node_children(decl);
        for child in children {
            self.walk_decl_subtree(child, &mut sites);
        }
        for (site, ident) in sites {
            let site_ty = self.session.types().type_at_location(site);
            let sym = self.session.symbols().symbol_at_location(ident);
            if let Some(sym) = sym {
                let import_decls = self.declarations(&[sym]);
                for d in &import_decls[0] {
                    imports::imported(
                        self.session,
                        *d,
                        &mut self.reachable,
                        &mut self.direct,
                        &mut self.by_file,
                    );
                }
                let target_sym = self.session.symbols().resolve_alias(sym).unwrap_or(sym);
                let target_decls = self.declarations(&[target_sym]);
                for &target in &target_decls[0] {
                    let kind = self.session.read().node_kind(target);
                    if matches!(
                        kind,
                        SyntaxKind::InterfaceDeclaration
                            | SyntaxKind::ClassDeclaration
                            | SyntaxKind::TypeAliasDeclaration
                            | SyntaxKind::EnumDeclaration
                            | SyntaxKind::VariableDeclaration
                            | SyntaxKind::FunctionDeclaration
                    ) {
                        self.visit_declaration(target, depth + 1);
                    }
                }
            }
            self.visit_type(site_ty, depth + 1);
        }
    }

    fn visit_located(&mut self, symbols: &[SymbolId], depth: usize, properties: bool) {
        let groups = self.declarations(symbols);
        let mut locations: Vec<(SymbolId, NodeId)> = Vec::new();
        for (&sym, group) in symbols.iter().zip(groups.iter()) {
            let decl = if properties {
                group.iter().copied().find(|&d| self.user(d))
            } else {
                group.first().copied()
            };
            if let Some(d) = decl {
                locations.push((sym, d));
            } else if group.is_empty() {
                self.reached_any_or_budget = true;
            }
        }
        for (sym, decl) in locations {
            let ty = self.session.types().type_of_symbol_at_location(sym, decl);
            if properties {
                let file = self.session.ast().node_file(decl);
                if let Some(file) = file {
                    imports::record(self.session, file, &mut self.reachable, &mut self.by_file);
                }
                self.visit_declaration(decl, depth + 1);
            }
            self.visit_type(ty, depth + 1);
        }
    }

    fn visit_type(&mut self, ty: TypeId, depth: usize) {
        if self.visited_types.contains(&ty) {
            return;
        }
        let group = self.session.types().type_group(ty);
        if group.is_any || group.is_error {
            self.reached_any_or_budget = true;
            if group.is_error {
                self.incomplete = true;
            }
            return;
        }
        if self.over_budget(depth) {
            return;
        }
        self.visited_types.insert(ty);
        for arg in group
            .constituents
            .iter()
            .chain(group.type_arguments.iter())
            .chain(group.alias_type_arguments.iter())
        {
            self.visit_type(*arg, depth + 1);
        }
        let mut syms = Vec::new();
        if let Some(s) = group.symbol {
            syms.push(s);
        }
        if let Some(s) = group.alias_symbol {
            syms.push(s);
        }
        let decls: Vec<NodeId> = self.declarations(&syms).into_iter().flatten().collect();
        let sources: Vec<NodeId> = decls.iter().copied().filter(|&d| self.user(d)).collect();
        for &decl in &sources {
            let file = self.session.ast().node_file(decl);
            if let Some(file) = file {
                imports::record(self.session, file, &mut self.reachable, &mut self.by_file);
            }
            self.visit_declaration(decl, depth + 1);
        }
        if !group.is_object || (!decls.is_empty() && sources.is_empty()) {
            return;
        }
        let members = self.session.types().type_members(ty);
        for base in members.bases {
            self.visit_type(base, depth + 1);
        }
        self.visit_located(&members.properties, depth, true);
        if let Some(si) = members.string_index {
            self.visit_type(si, depth + 1);
        }
        if let Some(ni) = members.number_index {
            self.visit_type(ni, depth + 1);
        }
        for sig in members
            .call_signatures
            .into_iter()
            .chain(members.construct_signatures)
        {
            let decl = self.session.symbols().signature_declaration(sig);
            let Some(decl) = decl else {
                self.incomplete = true;
                continue;
            };
            if !self.user(decl) {
                continue;
            }
            let file = self.session.ast().node_file(decl);
            if let Some(file) = file {
                imports::record(self.session, file, &mut self.reachable, &mut self.by_file);
            }
            self.visit_declaration(decl, depth + 1);
            let parts = self.session.types().signature_parts(sig);
            self.visit_located(&parts.parameters, depth, false);
            self.visit_type(parts.return_type, depth + 1);
        }
    }

    fn run(mut self, roots: &[TypeRoot]) -> Option<Uncertainty> {
        for root in roots {
            imports::record(
                self.session,
                root.file,
                &mut self.reachable,
                &mut self.by_file,
            );
            self.visit_type(root.ty, 0);
            self.visit_declaration(root.declaration, 0);
        }
        let missing = if !self.direct.is_empty() {
            Some(&self.direct)
        } else if self.reached_any_or_budget && !self.reachable.is_empty() {
            Some(&self.reachable)
        } else {
            None
        };
        if let Some(names) = missing {
            return Some(Uncertainty {
                reason: UncertaintyReason::UnresolvedImport,
                detail: format!(
                    "unresolved import in declaring file: {}",
                    names
                        .iter()
                        .map(String::as_str)
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
            });
        }
        if self.incomplete {
            return Some(Uncertainty {
                reason: UncertaintyReason::UnresolvedType,
                detail: "TypeScript could not resolve a type or its declaration".to_string(),
            });
        }
        None
    }
}

// @topic ts-compiler-adapter
pub fn type_uncertainty(session: &mut TsSession<'_>, roots: &[TypeRoot]) -> Option<Uncertainty> {
    TypeWalker::new(session).run(roots)
}
