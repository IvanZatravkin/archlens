//! Versioned helper equivalence over a function and its reachable Naga module IR.
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use naga::Module;
use serde_json::{Value, json};

mod expressions;
mod types;

pub(crate) use expressions::helper_form;

pub(crate) static VERSION: LazyLock<String> =
    LazyLock::new(|| format!("naga-{}-v1", archlens_types::NAGA_VERSION));

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
enum Ref {
    Function(usize),
    Type(usize),
    Global(usize),
    Constant(usize),
    Override(usize),
    GlobalExpr(usize),
}

struct Builder<'a> {
    module: &'a Module,
    nodes: Vec<Value>,
    interned: HashMap<String, usize>,
    memo: HashMap<Ref, usize>,
    active: HashSet<Ref>,
    node_bytes: usize,
    node_budget: usize,
}

impl Builder<'_> {
    fn node(&mut self, key: Ref, tag: &str, payload: Value) -> Result<usize, String> {
        let wrapped = json!({ "kind": tag, "value": payload });
        let bytes = serde_json::to_string(&wrapped).map_err(|error| error.to_string())?;
        if let Some(id) = self.interned.get(&bytes) {
            self.memo.insert(key, *id);
            return Ok(*id);
        }
        self.node_bytes = self.node_bytes.saturating_add(bytes.len());
        if self.node_bytes > self.node_budget {
            return Err("aggregate helper-equivalence output budget exceeded".to_owned());
        }
        let id = self.nodes.len();
        self.nodes.push(wrapped);
        self.interned.insert(bytes, id);
        self.memo.insert(key, id);
        Ok(id)
    }

    fn begin(&mut self, key: Ref) -> Result<Option<usize>, String> {
        if let Some(id) = self.memo.get(&key) {
            return Ok(Some(*id));
        }
        // Nested module references must fit the WebAssembly stack.
        if self.active.len() >= 128 {
            return Err("helper-equivalence module reference depth exceeded".to_owned());
        }
        if !self.active.insert(key) {
            return Err(format!("cyclic module IR at {key:?}"));
        }
        Ok(None)
    }

    fn finish(&mut self, key: Ref, tag: &str, payload: Value) -> Result<usize, String> {
        self.active.remove(&key);
        self.node(key, tag, payload)
    }
}

fn object_variant_mut<'a>(value: &'a mut Value, variant: &str) -> Result<&'a mut Value, String> {
    value
        .as_object_mut()
        .and_then(|object| object.get_mut(variant))
        .ok_or_else(|| format!("Naga serialization omitted {variant}"))
}

fn set_override(value: &mut Value, variant: &str, field: &str) -> Result<(), String> {
    let size = object_variant_mut(value, variant)?
        .get_mut(field)
        .ok_or_else(|| format!("Naga {variant} omitted {field}"))?;
    *size = json!({ "Pending": true });
    Ok(())
}

fn set_tuple(value: &mut Value, variant: &str, id: usize) -> Result<(), String> {
    let target = value
        .as_object_mut()
        .and_then(|object| object.get_mut(variant))
        .ok_or_else(|| format!("Naga serialization omitted {variant}"))?;
    *target = json!(id);
    Ok(())
}

fn set_field(value: &mut Value, variant: &str, field: &str, id: usize) -> Result<(), String> {
    let target = object_variant_mut(value, variant)?
        .get_mut(field)
        .ok_or_else(|| format!("Naga {variant} omitted {field}"))?;
    *target = json!(id);
    Ok(())
}

fn set_json_field(value: &mut Value, field: &str, id: usize) -> Result<(), String> {
    let target = value
        .as_object_mut()
        .and_then(|object| object.get_mut(field))
        .ok_or_else(|| format!("Naga serialization omitted {field}"))?;
    *target = json!(id);
    Ok(())
}

fn set_variant_field(value: &mut Value, field: &str, id: usize) -> Result<(), String> {
    let variant = value
        .as_object()
        .and_then(|object| object.keys().next())
        .cloned()
        .ok_or_else(|| "invalid Naga expression serialization".to_owned())?;
    set_field(value, &variant, field, id)
}
