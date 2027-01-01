use naga::Handle;
use naga::ir::{ArraySize, TypeInner};
use serde_json::{Value, json};

use super::{Builder, Ref, object_variant_mut, set_field, set_override};

impl Builder<'_> {
    pub(super) fn ty(&mut self, handle: Handle<naga::Type>) -> Result<usize, String> {
        let key = Ref::Type(handle.index());
        if let Some(id) = self.begin(key)? {
            return Ok(id);
        }
        let ty = &self.module.types[handle];
        let mut value = serde_json::to_value(&ty.inner).map_err(|error| error.to_string())?;
        match &ty.inner {
            TypeInner::Pointer { base, .. } => {
                set_field(&mut value, "Pointer", "base", self.ty(*base)?)?
            }
            TypeInner::Array { base, size, .. } => {
                set_field(&mut value, "Array", "base", self.ty(*base)?)?;
                if let ArraySize::Pending(_) = size {
                    // The legacy form records an override-sized array without the override identity.
                    set_override(&mut value, "Array", "size")?;
                }
                object_variant_mut(&mut value, "Array")?
                    .as_object_mut()
                    .unwrap()
                    .remove("stride");
            }
            TypeInner::BindingArray { base, size } => {
                set_field(&mut value, "BindingArray", "base", self.ty(*base)?)?;
                if let ArraySize::Pending(_) = size {
                    // Keep the same override-size equivalence as ordinary arrays.
                    set_override(&mut value, "BindingArray", "size")?;
                }
            }
            TypeInner::Struct { members, .. } => {
                // Type spelling and physical layout are not part of the helper's structural type.
                let json_members = object_variant_mut(&mut value, "Struct")?
                    .get_mut("members")
                    .and_then(Value::as_array_mut)
                    .ok_or_else(|| "Naga struct serialization omitted members".to_owned())?;
                for (member, json_member) in members.iter().zip(json_members) {
                    let member_object = json_member
                        .as_object_mut()
                        .ok_or_else(|| "invalid Naga struct member".to_owned())?;
                    member_object.remove("name");
                    member_object.remove("offset");
                    member_object.insert("ty".to_owned(), json!(self.ty(member.ty)?));
                }
                object_variant_mut(&mut value, "Struct")?
                    .as_object_mut()
                    .unwrap()
                    .remove("span");
            }
            TypeInner::Scalar(_)
            | TypeInner::Vector { .. }
            | TypeInner::Matrix { .. }
            | TypeInner::CooperativeMatrix { .. }
            | TypeInner::Atomic(_)
            | TypeInner::ValuePointer { .. }
            | TypeInner::Image { .. }
            | TypeInner::Sampler { .. }
            | TypeInner::AccelerationStructure { .. }
            | TypeInner::RayQuery { .. } => {}
        }
        self.finish(key, "type", value)
    }
}
