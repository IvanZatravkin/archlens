use std::collections::BTreeSet;

use naga::{
    Module,
    common::wgsl::TypeContext,
    ir::{AddressSpace, ImageClass, TypeInner},
};

use super::super::SpanFact;
use super::access::AccessCollector;
use super::interface::{
    BindingFact, EntryPointFact, ModuleContracts, ModuleTypeContext, StructFact, StructFieldFact,
    address_space_label, is_builtin_struct, push_io_type, resource_class_of, stage_str,
    storage_access_label, unwrap_binding_array,
};

pub(crate) fn extract_contracts(module: &Module) -> ModuleContracts {
    let type_ctx = ModuleTypeContext(module);

    let bindings = module
        .global_variables
        .iter()
        .filter_map(|(handle, var)| {
            let rb = var.binding?;
            let unwrapped_ty = unwrap_binding_array(module, var.ty);
            let struct_name = match module.types[unwrapped_ty].inner {
                TypeInner::Struct { .. } => module.types[unwrapped_ty].name.clone(),
                _ => None,
            };
            let storage_access = match var.space {
                AddressSpace::Storage { access } => storage_access_label(access),
                AddressSpace::Handle => match module.types[unwrapped_ty].inner {
                    TypeInner::Image {
                        class: ImageClass::Storage { access, .. },
                        ..
                    } => storage_access_label(access),
                    _ => None,
                },
                _ => None,
            };
            Some(BindingFact {
                name: var.name.clone(),
                group: rb.group,
                binding: rb.binding,
                address_space: address_space_label(var.space),
                storage_access,
                resource_class: resource_class_of(module, var.space, unwrapped_ty),
                wgsl_type: type_ctx.type_to_string(var.ty),
                struct_name,
                span: module.global_variables.get_span(handle).into(),
            })
        })
        .collect::<Vec<_>>();

    let structs = module
        .types
        .iter()
        .filter_map(|(handle, ty)| {
            if is_builtin_struct(module, handle) {
                return None;
            }
            let TypeInner::Struct { ref members, .. } = ty.inner else {
                return None;
            };
            let name = ty.name.clone()?;
            let fields = members
                .iter()
                .map(|member| StructFieldFact {
                    name: member.name.clone().unwrap_or_default(),
                    wgsl_type: type_ctx.type_to_string(member.ty),
                })
                .collect();
            Some(StructFact {
                name,
                span: module.types.get_span(handle).into(),
                fields,
            })
        })
        .collect::<Vec<_>>();

    let entry_points = module
        .entry_points
        .iter()
        .map(|entry| {
            let mut inputs = Vec::new();
            for arg in &entry.function.arguments {
                push_io_type(
                    module,
                    &type_ctx,
                    arg.name.clone(),
                    arg.ty,
                    arg.binding.as_ref(),
                    &mut inputs,
                );
            }
            let mut outputs = Vec::new();
            if let Some(ref result) = entry.function.result {
                push_io_type(
                    module,
                    &type_ctx,
                    None,
                    result.ty,
                    result.binding.as_ref(),
                    &mut outputs,
                );
            }
            let mut collector = AccessCollector::new(module);
            let empty_args = vec![BTreeSet::new(); entry.function.arguments.len()];
            collector.walk_function(&entry.function, &empty_args, &mut Vec::new());
            EntryPointFact {
                name: entry.name.clone(),
                stage: stage_str(entry.stage),
                // Naga does not retain entry-point declaration spans in IR.
                span: SpanFact { start: 0, end: 0 },
                inputs,
                outputs,
                accesses: collector.finish(),
            }
        })
        .collect::<Vec<_>>();

    ModuleContracts {
        bindings,
        structs,
        entry_points,
    }
}
