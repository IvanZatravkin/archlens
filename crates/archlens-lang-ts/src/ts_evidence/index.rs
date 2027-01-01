use archlens_tsrs::TsSession;
use archlens_types::{FileId, NodeId, SyntaxKind};
use rustc_hash::{FxHashMap, FxHashSet};

use archlens_types::ts_types::DeclRef;

use super::syntax::{
    declaration_kind, function_value, is_callable, name_of, qualified_name, top_level,
};

pub(super) struct DeclIndex {
    sources: Vec<FileId>,
    source_set: FxHashSet<FileId>,
    nodes: Vec<NodeId>,
    decl_order: Vec<NodeId>,
    declarations: FxHashMap<NodeId, DeclRef>,
    refs: FxHashMap<NodeId, DeclRef>,
    jsx_owners: FxHashSet<NodeId>,
    lazy_owners: bool,
}

impl DeclIndex {
    pub(super) fn declaration_at(&self, node: NodeId) -> Option<&DeclRef> {
        self.refs.get(&node)
    }

    pub(super) fn owner_of(
        &self,
        session: &mut TsSession<'_>,
        node: NodeId,
        scope: OwnerScope,
    ) -> Option<DeclRef> {
        let mut current = session.ast().node_parent(node);
        while let Some(n) = current {
            let k = session.read().node_kind(n);
            if k == SyntaxKind::SourceFile {
                break;
            }
            if scope == OwnerScope::Module && k == SyntaxKind::TypeAliasDeclaration {
                current = session.ast().node_parent(n);
                continue;
            }
            if scope != OwnerScope::Declaration
                && k == SyntaxKind::VariableDeclaration
                && function_value(session, n).is_none()
                && (scope == OwnerScope::Module || !top_level(session, n))
            {
                current = session.ast().node_parent(n);
                continue;
            }
            if let Some(ref_) = self.declarations.get(&n) {
                return Some(ref_.clone());
            }
            if self.lazy_owners
                && let Some(kind) = declaration_kind(session, n)
            {
                let span = session.node_span(n);
                let name = name_of(session, n).unwrap_or_else(|| "default".to_string());
                let qualified_name = qualified_name(session, n, &name);
                return Some(DeclRef {
                    file: span.file,
                    kind: kind.to_string(),
                    name,
                    qualified_name,
                    start: span.start,
                });
            }
            current = session.ast().node_parent(n);
        }
        None
    }
    pub(super) fn sources(&self) -> &[FileId] {
        &self.sources
    }

    pub(super) fn nodes(&self) -> &[NodeId] {
        &self.nodes
    }

    pub(super) fn decl_order(&self) -> &[NodeId] {
        &self.decl_order
    }

    pub(super) fn source_set(&self) -> &FxHashSet<FileId> {
        &self.source_set
    }

    pub(super) fn jsx_owners(&self) -> &FxHashSet<NodeId> {
        &self.jsx_owners
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum OwnerScope {
    Declaration,
    Symbol,
    Module,
}

pub(super) fn collect_import_index(session: &mut TsSession<'_>, files: &[FileId]) -> DeclIndex {
    let mut nodes = Vec::new();
    let mut source_set = FxHashSet::default();
    for &file in files {
        source_set.insert(file);
        nodes.extend(session.ast().collect_preorder(file));
    }
    DeclIndex {
        sources: files.to_vec(),
        source_set,
        nodes,
        decl_order: Vec::new(),
        declarations: FxHashMap::default(),
        refs: FxHashMap::default(),
        jsx_owners: FxHashSet::default(),
        lazy_owners: true,
    }
}

pub(super) fn collect_index(session: &mut TsSession<'_>, files: &[FileId]) -> DeclIndex {
    let mut nodes = Vec::new();
    let mut decl_order = Vec::new();
    let mut declarations = FxHashMap::default();
    let mut refs = FxHashMap::default();
    let mut jsx_owners = FxHashSet::default();
    let mut source_set = FxHashSet::default();

    for &file in files {
        source_set.insert(file);
        let rel = session.file_path(file);
        let preorder = session.ast().collect_preorder(file);
        for node in preorder {
            nodes.push(node);
            if let Some(kind) = declaration_kind(session, node) {
                let name = name_of(session, node).unwrap_or_else(|| "default".to_string());
                let qname = qualified_name(session, node, &name);
                let span = session.node_span(node);
                let decl_ref = DeclRef {
                    file: rel.clone(),
                    kind: kind.to_string(),
                    name,
                    qualified_name: qname,
                    start: span.start,
                };
                decl_order.push(node);
                declarations.insert(node, decl_ref.clone());
                refs.insert(node, decl_ref.clone());
                if let Some(name_node) = session.ast().node_declaration_name(node) {
                    refs.insert(name_node, decl_ref);
                }
            }
            let nk = session.read().node_kind(node);
            if matches!(
                nk,
                SyntaxKind::JsxElement
                    | SyntaxKind::JsxSelfClosingElement
                    | SyntaxKind::JsxFragment
            ) {
                let mut current = session.ast().node_parent(node);
                while let Some(cur) = current {
                    if session.read().node_kind(cur) == SyntaxKind::SourceFile {
                        break;
                    }
                    if declarations.contains_key(&cur) && is_callable(session, cur) {
                        jsx_owners.insert(cur);
                    }
                    current = session.ast().node_parent(cur);
                }
            }
        }
    }

    DeclIndex {
        sources: files.to_vec(),
        source_set,
        nodes,
        decl_order,
        declarations,
        refs,
        jsx_owners,
        lazy_owners: false,
    }
}

// ---------------------------------------------------------------------------
