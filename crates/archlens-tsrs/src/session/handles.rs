use archlens_types::ts::{FileId, NodeId, SignatureId, SymbolId, TypeId};
use rustc_hash::FxHashMap;
use tsrs_ast::{Node, SourceFile, Symbol};
use tsrs_checker::{Signature, Type};
use tsrs_core::P;

pub(super) struct Handles {
    files: Vec<P<SourceFile>>,
    file_ids: FxHashMap<P<SourceFile>, FileId>,
    nodes: Vec<P<Node>>,
    node_ids: FxHashMap<P<Node>, NodeId>,
    symbols: Vec<P<Symbol>>,
    symbol_ids: FxHashMap<P<Symbol>, SymbolId>,
    types: Vec<P<Type>>,
    type_ids: FxHashMap<P<Type>, TypeId>,
    signatures: Vec<P<Signature>>,
    signature_ids: FxHashMap<P<Signature>, SignatureId>,
}

impl Handles {
    pub(super) fn new(user_sources: &[P<SourceFile>]) -> Self {
        let mut handles = Self {
            files: Vec::with_capacity(user_sources.len()),
            file_ids: FxHashMap::default(),
            nodes: Vec::new(),
            node_ids: FxHashMap::default(),
            symbols: Vec::new(),
            symbol_ids: FxHashMap::default(),
            types: Vec::new(),
            type_ids: FxHashMap::default(),
            signatures: Vec::new(),
            signature_ids: FxHashMap::default(),
        };
        for &sf in user_sources {
            handles.intern_file(sf);
        }
        handles
    }

    pub(super) fn intern_file(&mut self, sf: P<SourceFile>) -> FileId {
        if let Some(&id) = self.file_ids.get(&sf) {
            return id;
        }
        let id = FileId(self.files.len() as u32);
        self.files.push(sf);
        self.file_ids.insert(sf, id);
        id
    }

    pub(super) fn intern_node(&mut self, node: P<Node>) -> NodeId {
        if let Some(&id) = self.node_ids.get(&node) {
            return id;
        }
        let id = NodeId(self.nodes.len() as u32);
        self.nodes.push(node);
        self.node_ids.insert(node, id);
        id
    }

    pub(super) fn intern_symbol(&mut self, sym: P<Symbol>) -> SymbolId {
        if let Some(&id) = self.symbol_ids.get(&sym) {
            return id;
        }
        let id = SymbolId(self.symbols.len() as u32);
        self.symbols.push(sym);
        self.symbol_ids.insert(sym, id);
        id
    }

    pub(super) fn intern_type(&mut self, ty: P<Type>) -> TypeId {
        if let Some(&id) = self.type_ids.get(&ty) {
            return id;
        }
        let id = TypeId(self.types.len() as u32);
        self.types.push(ty);
        self.type_ids.insert(ty, id);
        id
    }

    pub(super) fn intern_signature(&mut self, sig: P<Signature>) -> SignatureId {
        if let Some(&id) = self.signature_ids.get(&sig) {
            return id;
        }
        let id = SignatureId(self.signatures.len() as u32);
        self.signatures.push(sig);
        self.signature_ids.insert(sig, id);
        id
    }

    #[inline]
    pub(super) fn sf(&self, id: FileId) -> P<SourceFile> {
        self.files[id.0 as usize]
    }

    #[inline]
    pub(super) fn node(&self, id: NodeId) -> P<Node> {
        self.nodes[id.0 as usize]
    }

    #[inline]
    pub(super) fn sym(&self, id: SymbolId) -> P<Symbol> {
        self.symbols[id.0 as usize]
    }

    #[inline]
    pub(super) fn ty(&self, id: TypeId) -> P<Type> {
        self.types[id.0 as usize]
    }

    #[inline]
    pub(super) fn sig(&self, id: SignatureId) -> P<Signature> {
        self.signatures[id.0 as usize]
    }
}
