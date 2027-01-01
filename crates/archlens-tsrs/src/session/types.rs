use crate::scanner::compact_empty_tuples;
use archlens_types::ts::{
    NodeId, SignatureId, SignatureParts, SymbolId, TypeGroup, TypeId, TypeMembers,
};
use tsrs_ast::Kind;
use tsrs_checker::{
    Flags as NodeBuilderFlags, ObjectFlags, SignatureKind as TsSignatureKind, TypeDataTag,
    TypeFlags, TypeFormatFlags,
};
use tsrs_compiler::CheckerHandle;

// @topic ts-compiler-adapter
pub struct Types<'s> {
    pub(super) handles: &'s mut super::handles::Handles,
    pub(super) checker: &'s mut CheckerHandle,
}
impl Types<'_> {
    pub fn declared_type(&mut self, sym: SymbolId) -> Option<TypeId> {
        let s = self.handles.sym(sym);
        if !s.flags().intersects(tsrs_ast::SymbolFlags::Type) {
            return None;
        }
        let ty = self.checker.get_declared_type_of_symbol_exported(s);
        Some(self.handles.intern_type(ty))
    }

    pub fn is_indeterminate(&self, ty: TypeId) -> bool {
        self.handles
            .ty(ty)
            .flags()
            .intersects(TypeFlags::Any | TypeFlags::Unknown | TypeFlags::Never)
    }

    pub fn type_at_location(&mut self, node: NodeId) -> TypeId {
        let handles = &mut self.handles;
        let checker = &mut self.checker;

        let n = handles.node(node);
        let ty = checker.get_type_at_location(n);
        handles.intern_type(ty)
    }

    pub fn type_of_symbol_at_location(&mut self, sym: SymbolId, node: NodeId) -> TypeId {
        let handles = &mut self.handles;
        let checker = &mut self.checker;

        let s = handles.sym(sym);
        let n = handles.node(node);
        let ty = checker
            .get_type_of_symbol_at_location(s, Some(n))
            .unwrap_or_else(|| checker.get_type_of_symbol_exported(s));
        handles.intern_type(ty)
    }

    pub fn non_nullable_type(&mut self, ty: TypeId) -> TypeId {
        let handles = &mut self.handles;
        let checker = &mut self.checker;

        let t = handles.ty(ty);
        let nn = checker.get_non_nullable_type(t);
        handles.intern_type(nn)
    }

    pub fn awaited_type(&mut self, ty: TypeId) -> Option<TypeId> {
        let handles = &mut self.handles;
        let checker = &mut self.checker;

        let t = handles.ty(ty);
        let aw = checker.get_awaited_type_exported(t)?;
        Some(handles.intern_type(aw))
    }

    pub fn property_of_type(&mut self, ty: TypeId, name: &str) -> Option<SymbolId> {
        let handles = &mut self.handles;
        let checker = &mut self.checker;

        let t = handles.ty(ty);
        let definite = checker.get_non_nullable_type(t);
        let prop = checker.get_property_of_type_exported(definite, name)?;
        Some(handles.intern_symbol(prop))
    }

    pub fn type_group(&mut self, ty: TypeId) -> TypeGroup {
        let handles = &mut self.handles;
        let checker = &mut self.checker;

        let t = handles.ty(ty);
        let flags = t.flags();
        let obj_flags = t.object_flags();
        let is_any = flags.intersects(TypeFlags::Any);
        let is_void = flags.intersects(TypeFlags::Void);
        let is_never = flags.intersects(TypeFlags::Never);
        let is_object = flags.intersects(TypeFlags::Object);
        let is_union = t.is_union();
        let is_intersection = t.is_intersection();

        // Mirror `Checker::is_error_type`: intrinsic `error` type OR `Any` with alias symbol.
        let is_error = is_any
            && (t.alias().is_some()
                || (t.data_tag() == TypeDataTag::Intrinsic
                    && t.as_intrinsic_type().intrinsic_name() == "error"));

        let symbol = t.symbol().map(|s| handles.intern_symbol(s));
        let (alias_symbol, alias_type_arguments) = match t.alias() {
            Some(alias) => {
                let asym = alias.symbol().map(|s| handles.intern_symbol(s));
                let aargs: Vec<TypeId> = alias
                    .type_arguments()
                    .iter()
                    .copied()
                    .map(|a| handles.intern_type(a))
                    .collect();
                (asym, aargs)
            }
            None => (None, Vec::new()),
        };

        let constituents: Vec<TypeId> = if is_union || is_intersection {
            t.types()
                .iter()
                .copied()
                .map(|c| handles.intern_type(c))
                .collect()
        } else {
            Vec::new()
        };

        let type_arguments: Vec<TypeId> =
            if is_object && obj_flags.intersects(ObjectFlags::Reference) {
                checker
                    .get_type_arguments_exported(t)
                    .iter()
                    .copied()
                    .map(|a| handles.intern_type(a))
                    .collect()
            } else {
                Vec::new()
            };

        TypeGroup {
            is_any,
            is_void,
            is_never,
            is_object,
            is_error,
            is_union,
            is_intersection,
            symbol,
            alias_symbol,
            constituents,
            type_arguments,
            alias_type_arguments,
        }
    }

    pub fn type_members(&mut self, ty: TypeId) -> TypeMembers {
        let handles = &mut self.handles;
        let checker = &mut self.checker;

        let t = handles.ty(ty);
        let obj_flags = t.object_flags();
        let is_class_or_iface = obj_flags.intersects(ObjectFlags::ClassOrInterface);

        let bases: Vec<TypeId> = if is_class_or_iface {
            checker
                .get_base_types_exported(t)
                .iter()
                .copied()
                .map(|b| handles.intern_type(b))
                .collect()
        } else {
            Vec::new()
        };

        let properties: Vec<SymbolId> = checker
            .get_properties_of_type_exported(t)
            .iter()
            .copied()
            .map(|p| handles.intern_symbol(p))
            .collect();

        let call_signatures: Vec<SignatureId> = checker
            .get_signatures_of_type_exported(t, TsSignatureKind::Call)
            .iter()
            .copied()
            .map(|s| handles.intern_signature(s))
            .collect();

        let construct_signatures: Vec<SignatureId> = checker
            .get_signatures_of_type_exported(t, TsSignatureKind::Construct)
            .iter()
            .copied()
            .map(|s| handles.intern_signature(s))
            .collect();

        let string_index = checker
            .get_string_index_type(t)
            .map(|idx| handles.intern_type(idx));
        let number_index = checker
            .get_number_index_type(t)
            .map(|idx| handles.intern_type(idx));

        TypeMembers {
            bases,
            properties,
            call_signatures,
            construct_signatures,
            string_index,
            number_index,
        }
    }

    pub fn signature_parts(&mut self, sig: SignatureId) -> SignatureParts {
        let handles = &mut self.handles;
        let checker = &mut self.checker;

        let s = handles.sig(sig);
        let parameters: Vec<SymbolId> = s
            .parameters()
            .iter()
            .copied()
            .map(|p| handles.intern_symbol(p))
            .collect();
        let ret = checker.get_return_type_of_signature_exported(s);
        let return_type = handles.intern_type(ret);
        SignatureParts {
            parameters,
            return_type,
        }
    }

    pub fn is_type_assignable_to(&mut self, source: TypeId, target: TypeId) -> bool {
        let handles = &mut self.handles;
        let checker = &mut self.checker;

        let s = handles.ty(source);
        let t = handles.ty(target);
        checker.is_type_assignable_to_exported(s, t)
    }

    pub fn format_type_at(&mut self, ty: TypeId, node: NodeId) -> String {
        let handles = &mut self.handles;
        let checker = &mut self.checker;

        let t = handles.ty(ty);
        let n = handles.node(node);
        let mut flags = TypeFormatFlags::NoTruncation
            | TypeFormatFlags::UseTypeOfFunction
            | TypeFormatFlags::UseFullyQualifiedType
            | TypeFormatFlags::WriteTypeArgumentsOfSignature;
        if n.kind() == Kind::TypeAliasDeclaration {
            flags |= TypeFormatFlags::InTypeAlias;
        }
        let text = checker.type_to_string_ex_exported(t, Some(n), flags, None);
        compact_empty_tuples(&text)
    }

    pub fn format_type(&mut self, node: NodeId) -> String {
        let handles = &mut self.handles;
        let checker = &mut self.checker;

        let n = handles.node(node);
        let t = checker.get_type_at_location(n);
        let text =
            checker.type_to_string_ex_exported(t, Some(n), TypeFormatFlags::NoTruncation, None);
        compact_empty_tuples(&text)
    }

    pub fn format_signature(&mut self, decl: NodeId) -> Option<String> {
        let handles = &mut self.handles;
        let checker = &mut self.checker;

        let sig_id = super::symbols::declaration_signature(handles, checker, decl)?;
        let sig = handles.sig(sig_id);
        let n = handles.node(decl);
        let text = checker.signature_to_string_ex(
            sig,
            Some(n),
            TypeFormatFlags::NoTruncation | TypeFormatFlags::WriteArrowStyleSignature,
            None,
        );
        // TypeScript prints a signature as a function type, so a construct signature has no `new`
        // of its own. A signature that cannot be written as a declaration (it names an anonymous
        // class, say) is printed as `signature_to_string_ex` writes it, `new` included.
        let declarable = checker
            .signature_to_signature_declaration(
                sig,
                Kind::FunctionType,
                Some(n),
                NodeBuilderFlags::NoTruncation | NodeBuilderFlags::AllowEmptyTuple,
            )
            .is_some();
        let own = text
            .strip_prefix("abstract new ")
            .or_else(|| text.strip_prefix("new "))
            .filter(|_| declarable)
            .unwrap_or(&text);
        Some(compact_empty_tuples(own))
    }
}
