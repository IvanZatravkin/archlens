use archlens_types::ts::{FileId, NodeId, SignatureId, SignatureKind, SymbolId, TypeId};
use std::collections::HashSet;
use tsrs_ast::{self as ast, Node, SymbolFlags};
use tsrs_checker::{SignatureKind as TsSignatureKind, Type};
use tsrs_compiler::CheckerHandle;

// @topic ts-compiler-adapter
pub struct Symbols<'s> {
    pub(super) handles: &'s mut super::handles::Handles,
    pub(super) checker: &'s mut CheckerHandle,
}
use tsrs_core::P;

pub(super) fn declaration_signature(
    handles: &mut super::handles::Handles,
    checker: &mut CheckerHandle,
    decl: NodeId,
) -> Option<SignatureId> {
    let n = handles.node(decl);
    let sig = checker.get_signature_from_declaration_exported(n);
    if sig == checker.get_unknown_signature() {
        None
    } else {
        Some(handles.intern_signature(sig))
    }
}

impl Symbols<'_> {
    /// `checker.getSignatureFromDeclaration(decl)` (returns `None` for unknown signature).
    pub fn declaration_signature(&mut self, decl: NodeId) -> Option<SignatureId> {
        super::symbols::declaration_signature(self.handles, self.checker, decl)
    }
}
impl Symbols<'_> {
    pub fn symbol_at_location(&mut self, node: NodeId) -> Option<SymbolId> {
        let handles = &mut self.handles;
        let checker = &mut self.checker;

        let n = handles.node(node);
        let sym = checker.get_symbol_at_location_exported(n)?;
        Some(handles.intern_symbol(sym))
    }

    pub fn shorthand_value_symbol(&mut self, node: NodeId) -> Option<SymbolId> {
        let handles = &mut self.handles;
        let checker = &mut self.checker;

        let n = handles.node(node);
        let sym = checker.get_shorthand_assignment_value_symbol(Some(n))?;
        Some(handles.intern_symbol(sym))
    }

    pub fn export_local_target(&mut self, node: NodeId) -> Option<SymbolId> {
        let handles = &mut self.handles;
        let checker = &mut self.checker;

        let n = handles.node(node);
        let sym = checker.get_export_specifier_local_target_symbol(n)?;
        Some(handles.intern_symbol(sym))
    }

    pub fn module_symbol(&mut self, file: FileId) -> Option<SymbolId> {
        let handles = &mut self.handles;
        let checker = &mut self.checker;

        let sf = handles.sf(file);
        let sym = checker.get_symbol_at_location_exported(sf.as_node())?;
        Some(handles.intern_symbol(sym))
    }

    pub fn exports_of_module(&mut self, sym: SymbolId) -> Vec<SymbolId> {
        let handles = &mut self.handles;
        let checker = &mut self.checker;

        let s = handles.sym(sym);
        let mut exps = checker.get_exports_of_module_exported(s);
        // TypeScript's `getExportsOfModule` lists them in `compareSymbols` order (first
        // declaration's file and position); the table lists them as bound. Go's sort, because the
        // order is not total while source files are still loading.
        tsrs_core::goslices::sort_func(&mut exps, |a, b| {
            checker.compare_symbols_exported(Some(*a), Some(*b))
        });
        exps.into_iter().map(|e| handles.intern_symbol(e)).collect()
    }

    pub fn has_runtime_value(&mut self, sym: SymbolId) -> bool {
        self.checker
            .get_symbol_flags_exported(self.handles.sym(sym), true)
            .intersects(SymbolFlags::Value | SymbolFlags::ExportValue)
    }

    pub fn resolve_alias(&mut self, sym: SymbolId) -> Option<SymbolId> {
        let handles = &mut self.handles;
        let checker = &mut self.checker;

        let s = handles.sym(sym);
        if !s.flags().intersects(SymbolFlags::Alias) {
            return Some(sym);
        }
        let target = checker.get_aliased_symbol(s);
        if target == checker.get_unknown_symbol() {
            None
        } else {
            Some(handles.intern_symbol(target))
        }
    }

    pub fn root_symbols(&mut self, sym: SymbolId) -> Vec<SymbolId> {
        let handles = &mut self.handles;
        let checker = &mut self.checker;

        let s = handles.sym(sym);
        let roots = checker.get_root_symbols(s);
        roots
            .into_iter()
            .map(|r| handles.intern_symbol(r))
            .collect()
    }

    pub fn symbol_declarations(&mut self, sym: SymbolId) -> Vec<Option<NodeId>> {
        let handles = &mut self.handles;

        let decls: Vec<P<Node>> = handles.sym(sym).declarations().to_vec();
        decls
            .into_iter()
            .map(|d| {
                if ast::get_source_file_of_node(d).is_some() {
                    Some(handles.intern_node(d))
                } else {
                    None
                }
            })
            .collect()
    }

    pub fn value_declaration(&mut self, sym: SymbolId) -> Option<NodeId> {
        let handles = &mut self.handles;

        let d = handles.sym(sym).value_declaration()?;
        ast::get_source_file_of_node(d)?;
        Some(handles.intern_node(d))
    }

    pub fn signature_declaration(&mut self, sig: SignatureId) -> Option<NodeId> {
        let handles = &mut self.handles;

        let d = handles.sig(sig).declaration()?;
        ast::get_source_file_of_node(d)?;
        Some(handles.intern_node(d))
    }

    pub fn resolved_signature(&mut self, call: NodeId) -> Option<SignatureId> {
        let handles = &mut self.handles;
        let checker = &mut self.checker;

        let n = handles.node(call);
        let sig = checker.get_resolved_signature_exported(n);
        if sig == checker.get_unknown_signature() {
            None
        } else {
            Some(handles.intern_signature(sig))
        }
    }

    pub fn signature_alternatives(
        &mut self,
        ty: TypeId,
        kind: SignatureKind,
    ) -> (Vec<NodeId>, bool) {
        let handles = &mut self.handles;
        let checker = &mut self.checker;

        let ty = handles.ty(ty);
        let sig_kind = match kind {
            SignatureKind::Call => TsSignatureKind::Call,
            SignatureKind::Construct => TsSignatureKind::Construct,
        };
        let branches: Vec<P<Type>> = if ty.is_union() {
            ty.types().to_vec()
        } else {
            vec![ty]
        };
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        let mut missing = false;
        for branch in branches {
            let sigs = checker.get_signatures_of_type_exported(branch, sig_kind);
            for &sig in sigs {
                match sig.declaration() {
                    Some(decl) if ast::get_source_file_of_node(decl).is_some() => {
                        let nid = handles.intern_node(decl);
                        if seen.insert(nid) {
                            out.push(nid);
                        }
                    }
                    _ => missing = true,
                }
            }
        }
        (out, missing)
    }
}
