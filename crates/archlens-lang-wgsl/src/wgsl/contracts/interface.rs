use naga::{
    Handle, Module,
    common::wgsl::{TryToWgsl, TypeContext},
    ir::{AddressSpace, Binding, ImageClass, ShaderStage, StorageAccess, Type, TypeInner},
};
use serde::Serialize;

use super::super::SpanFact;

#[derive(Serialize)]
pub(crate) struct BindingFact {
    pub(crate) name: Option<String>,
    pub(crate) group: u32,
    pub(crate) binding: u32,
    pub(crate) address_space: &'static str,
    pub(crate) storage_access: Option<&'static str>,
    pub(crate) resource_class: &'static str,
    pub(crate) wgsl_type: String,
    pub(crate) struct_name: Option<String>,
    pub(crate) span: SpanFact,
}

#[derive(Serialize)]
pub(crate) struct StructFieldFact {
    pub(crate) name: String,
    pub(crate) wgsl_type: String,
}

#[derive(Serialize)]
pub(crate) struct StructFact {
    pub(crate) name: String,
    pub(crate) span: SpanFact,
    pub(crate) fields: Vec<StructFieldFact>,
}

#[derive(Serialize)]
pub(crate) struct EntryIoFact {
    pub(crate) name: Option<String>,
    pub(crate) wgsl_type: String,
    pub(crate) binding: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct EntryAccessFact {
    pub(crate) group: u32,
    pub(crate) binding: u32,
    pub(crate) name: Option<String>,
    pub(crate) access: &'static str,
}

#[derive(Serialize)]
pub(crate) struct EntryPointFact {
    pub(crate) name: String,
    pub(crate) stage: &'static str,
    pub(crate) span: SpanFact,
    pub(crate) inputs: Vec<EntryIoFact>,
    pub(crate) outputs: Vec<EntryIoFact>,
    pub(crate) accesses: Vec<EntryAccessFact>,
}

pub(crate) struct ModuleContracts {
    pub(crate) bindings: Vec<BindingFact>,
    pub(crate) structs: Vec<StructFact>,
    pub(crate) entry_points: Vec<EntryPointFact>,
}

pub(super) struct ModuleTypeContext<'a>(pub(super) &'a Module);

impl TypeContext for ModuleTypeContext<'_> {
    fn lookup_type(&self, handle: Handle<Type>) -> &Type {
        &self.0.types[handle]
    }

    fn type_name(&self, handle: Handle<Type>) -> &str {
        self.0.types[handle]
            .name
            .as_deref()
            .unwrap_or("{anonymous}")
    }

    fn write_unnamed_struct<W: core::fmt::Write>(
        &self,
        inner: &TypeInner,
        out: &mut W,
    ) -> core::fmt::Result {
        write!(out, "{{unnamed struct {inner:?}}}")
    }

    fn write_override<W: core::fmt::Write>(
        &self,
        handle: Handle<naga::Override>,
        out: &mut W,
    ) -> core::fmt::Result {
        match self.0.overrides[handle].name {
            Some(ref name) => out.write_str(name),
            None => write!(out, "{{override {handle:?}}}"),
        }
    }
}

pub(crate) fn stage_str(stage: ShaderStage) -> &'static str {
    match stage {
        ShaderStage::Vertex => "vertex",
        ShaderStage::Fragment => "fragment",
        ShaderStage::Compute => "compute",
        _ => "other",
    }
}

pub(super) fn address_space_label(space: AddressSpace) -> &'static str {
    match space {
        AddressSpace::Function => "function",
        AddressSpace::Private => "private",
        AddressSpace::WorkGroup => "workgroup",
        AddressSpace::Uniform => "uniform",
        AddressSpace::Storage { .. } => "storage",
        AddressSpace::Handle => "handle",
        AddressSpace::Immediate => "immediate",
        AddressSpace::TaskPayload => "task_payload",
        AddressSpace::RayPayload => "ray_payload",
        AddressSpace::IncomingRayPayload => "incoming_ray_payload",
    }
}

pub(super) fn storage_access_label(access: StorageAccess) -> Option<&'static str> {
    if access.contains(StorageAccess::ATOMIC) {
        Some("atomic")
    } else if access.contains(StorageAccess::LOAD | StorageAccess::STORE) {
        Some("load_store")
    } else if access.contains(StorageAccess::STORE) {
        Some("store")
    } else if access.contains(StorageAccess::LOAD) {
        Some("load")
    } else {
        None
    }
}

pub(super) fn unwrap_binding_array(module: &Module, mut ty: Handle<Type>) -> Handle<Type> {
    while let TypeInner::BindingArray { base, .. } = module.types[ty].inner {
        ty = base;
    }
    ty
}

pub(super) fn resource_class_of(
    module: &Module,
    space: AddressSpace,
    ty: Handle<Type>,
) -> &'static str {
    match space {
        AddressSpace::Uniform => "uniform-buffer",
        AddressSpace::Storage { .. } => "storage-buffer",
        AddressSpace::Handle => match module.types[ty].inner {
            TypeInner::Sampler { .. } => "sampler",
            TypeInner::Image {
                class: ImageClass::Storage { .. },
                ..
            } => "storage-texture",
            TypeInner::Image { .. } => "sampled-texture",
            _ => "other",
        },
        _ => "other",
    }
}

pub(super) fn is_builtin_struct(module: &Module, ty: Handle<Type>) -> bool {
    module
        .special_types
        .predeclared_types
        .values()
        .any(|handle| *handle == ty)
        || Some(ty) == module.special_types.external_texture_params
        || Some(ty) == module.special_types.external_texture_transfer_function
        || Some(ty) == module.special_types.ray_desc
        || Some(ty) == module.special_types.ray_intersection
        || Some(ty) == module.special_types.ray_vertex_return
}

fn format_io_binding(binding: &Binding) -> String {
    match binding {
        Binding::Location { location, .. } => format!("@location({location})"),
        Binding::BuiltIn(builtin) => match builtin.try_to_wgsl() {
            Some(name) => format!("@builtin({name})"),
            None => format!("@builtin({builtin:?})"),
        },
    }
}

pub(super) fn push_io_type(
    module: &Module,
    type_ctx: &ModuleTypeContext<'_>,
    name: Option<String>,
    ty: Handle<Type>,
    binding: Option<&Binding>,
    out: &mut Vec<EntryIoFact>,
) {
    if let Some(bound) = binding {
        out.push(EntryIoFact {
            name,
            wgsl_type: type_ctx.type_to_string(ty),
            binding: Some(format_io_binding(bound)),
        });
        return;
    }
    if let TypeInner::Struct { ref members, .. } = module.types[ty].inner
        && members.iter().any(|member| member.binding.is_some())
    {
        for member in members {
            out.push(EntryIoFact {
                name: member.name.clone(),
                wgsl_type: type_ctx.type_to_string(member.ty),
                binding: member.binding.as_ref().map(format_io_binding),
            });
        }
        return;
    }
    out.push(EntryIoFact {
        name,
        wgsl_type: type_ctx.type_to_string(ty),
        binding: None,
    });
}
