use std::collections::{HashMap, HashSet};

use naga::{
    Handle, Module,
    ir::{Block, Expression, Function, Statement},
};
use serde_json::{Value, json};

use super::{
    Builder, Ref, VERSION, object_variant_mut, set_field, set_json_field, set_tuple,
    set_variant_field,
};

pub(crate) fn helper_form(
    module: &Module,
    function: &Function,
    remaining_bytes: &mut usize,
) -> Result<String, String> {
    if *remaining_bytes == 0 {
        return Err("aggregate helper-equivalence output budget exceeded".to_owned());
    }
    let mut builder = Builder {
        module,
        nodes: Vec::new(),
        interned: HashMap::new(),
        memo: HashMap::new(),
        active: HashSet::new(),
        node_bytes: 0,
        node_budget: *remaining_bytes,
    };
    let key = Ref::Function(usize::MAX);
    let root = builder.function(key, function)?;
    let mut value = json!({ "kind": "naga-helper-equivalence", "version": VERSION.as_str(), "root": root, "nodes": builder.nodes });
    // arch-engine's form lists object keys in order.
    value.sort_all_objects();
    let form = serde_json::to_string(&value).map_err(|error| error.to_string())?;
    if form.len() > *remaining_bytes {
        return Err("aggregate helper-equivalence output budget exceeded".to_owned());
    }
    *remaining_bytes -= form.len();
    Ok(form)
}

impl Builder<'_> {
    fn global(&mut self, handle: Handle<naga::GlobalVariable>) -> Result<usize, String> {
        let key = Ref::Global(handle.index());
        if let Some(id) = self.begin(key)? {
            return Ok(id);
        }
        let item = &self.module.global_variables[handle];
        let identity = match &item.binding {
            // Bound resource identity is its binding plus type; unbound identity uses its name.
            Some(binding) => json!({ "group": binding.group, "binding": binding.binding }),
            None => {
                json!({
                    "name": item.name.as_ref().ok_or_else(|| "unnamed unbound global has no stable cross-module identity".to_owned())?,
                    "space": item.space,
                })
            }
        };
        let payload = json!({
            "identity": identity,
            "type": self.ty(item.ty)?,
            "initializer": item.init.map(|init| self.global_expr(init)).transpose()?,
        });
        self.finish(key, "global", payload)
    }

    fn constant(&mut self, handle: Handle<naga::Constant>) -> Result<usize, String> {
        let key = Ref::Constant(handle.index());
        if let Some(id) = self.begin(key)? {
            return Ok(id);
        }
        let item = &self.module.constants[handle];
        let name = item
            .name
            .as_ref()
            .ok_or_else(|| "unnamed constant has no stable cross-module identity".to_owned())?;
        let payload = json!({ "name": name, "type": self.ty(item.ty)?, "initializer": self.global_expr(item.init)? });
        self.finish(key, "constant", payload)
    }

    fn override_node(&mut self, handle: Handle<naga::Override>) -> Result<usize, String> {
        let key = Ref::Override(handle.index());
        if let Some(id) = self.begin(key)? {
            return Ok(id);
        }
        let item = &self.module.overrides[handle];
        let name = item
            .name
            .as_ref()
            .ok_or_else(|| "unnamed override has no stable cross-module identity".to_owned())?;
        let payload = json!({
            "name": name,
            "type": self.ty(item.ty)?,
            "initializer": item.init.map(|init| self.global_expr(init)).transpose()?,
            "id": item.id,
        });
        self.finish(key, "override", payload)
    }

    fn global_expr(&mut self, handle: Handle<Expression>) -> Result<usize, String> {
        let key = Ref::GlobalExpr(handle.index());
        if let Some(id) = self.begin(key)? {
            return Ok(id);
        }
        let expression = &self.module.global_expressions[handle];
        let mut value = serde_json::to_value(expression).map_err(|error| error.to_string())?;
        let operands = match expression {
            Expression::Constant(item) => {
                set_tuple(&mut value, "Constant", self.constant(*item)?)?;
                Vec::new()
            }
            Expression::Override(item) => {
                set_tuple(&mut value, "Override", self.override_node(*item)?)?;
                Vec::new()
            }
            Expression::GlobalVariable(item) => {
                set_tuple(&mut value, "GlobalVariable", self.global(*item)?)?;
                Vec::new()
            }
            Expression::ZeroValue(ty) => {
                set_tuple(&mut value, "ZeroValue", self.ty(*ty)?)?;
                Vec::new()
            }
            Expression::Compose { ty, components } => {
                set_field(&mut value, "Compose", "ty", self.ty(*ty)?)?;
                self.replace_expr_list(&mut value, "Compose", "components", components)?;
                Vec::new()
            }
            Expression::Literal(_) => Vec::new(),
            Expression::Access { base, index } => vec![("base", *base), ("index", *index)],
            Expression::AccessIndex { base, .. } => vec![("base", *base)],
            Expression::Splat { value, .. } => vec![("value", *value)],
            Expression::Swizzle { vector, .. } => vec![("vector", *vector)],
            Expression::Unary { expr, .. } => vec![("expr", *expr)],
            Expression::Binary { left, right, .. } => vec![("left", *left), ("right", *right)],
            Expression::Select {
                condition,
                accept,
                reject,
            } => vec![
                ("condition", *condition),
                ("accept", *accept),
                ("reject", *reject),
            ],
            Expression::Relational { argument, .. } => vec![("argument", *argument)],
            Expression::Math {
                arg,
                arg1,
                arg2,
                arg3,
                ..
            } => [
                Some(("arg", *arg)),
                arg1.map(|h| ("arg1", h)),
                arg2.map(|h| ("arg2", h)),
                arg3.map(|h| ("arg3", h)),
            ]
            .into_iter()
            .flatten()
            .collect(),
            Expression::As { expr, .. } => vec![("expr", *expr)],
            Expression::FunctionArgument(_)
            | Expression::LocalVariable(_)
            | Expression::CallResult(_)
            | Expression::Load { .. }
            | Expression::Derivative { .. }
            | Expression::ArrayLength(_)
            | Expression::ImageQuery { .. }
            | Expression::ImageSample { .. }
            | Expression::ImageLoad { .. }
            | Expression::RayQueryVertexPositions { .. }
            | Expression::RayQueryGetIntersection { .. }
            | Expression::CooperativeLoad { .. }
            | Expression::CooperativeMultiplyAdd { .. }
            | Expression::RayQueryProceedResult
            | Expression::SubgroupBallotResult
            | Expression::AtomicResult { .. }
            | Expression::WorkGroupUniformLoadResult { .. }
            | Expression::SubgroupOperationResult { .. } => {
                return Err("unsupported expression in module initializer".to_owned());
            }
        };
        for (field, handle) in operands {
            set_variant_field(&mut value, field, self.global_expr(handle)?)?;
        }
        self.finish(key, "global-expression", value)
    }

    fn replace_expr_list(
        &mut self,
        value: &mut Value,
        variant: &str,
        field: &str,
        handles: &[Handle<Expression>],
    ) -> Result<(), String> {
        let array = object_variant_mut(value, variant)?
            .get_mut(field)
            .and_then(Value::as_array_mut)
            .ok_or_else(|| format!("Naga {variant} omitted {field}"))?;
        for (target, handle) in array.iter_mut().zip(handles) {
            *target = json!(self.global_expr(*handle)?);
        }
        Ok(())
    }

    fn function(&mut self, key: Ref, function: &Function) -> Result<usize, String> {
        if let Some(id) = self.begin(key)? {
            return Ok(id);
        }
        let value = self.function_value(function)?;
        self.finish(key, "function", value)
    }

    fn function_value(&mut self, function: &Function) -> Result<Value, String> {
        let mut normalized = super::super::normalize_function(function);
        normalized.diagnostic_filter_leaf = None;
        let mut value = serde_json::to_value(&normalized).map_err(|error| error.to_string())?;
        for (index, argument) in function.arguments.iter().enumerate() {
            self.replace_type_field(&mut value, "arguments", argument.ty, index)?;
        }
        if let Some(result) = &function.result {
            let id = self.ty(result.ty)?;
            set_json_field(value.get_mut("result").unwrap(), "ty", id)?;
        }
        for (index, (_, local)) in function.local_variables.iter().enumerate() {
            let id = self.ty(local.ty)?;
            let target = value
                .get_mut("local_variables")
                .and_then(Value::as_array_mut)
                .and_then(|items| items.get_mut(index))
                .ok_or_else(|| "Naga function omitted local variables".to_owned())?;
            set_json_field(target, "ty", id)?;
        }
        let expressions = value
            .get_mut("expressions")
            .and_then(Value::as_array_mut)
            .ok_or_else(|| "Naga function omitted expressions".to_owned())?;
        for (index, (_, expression)) in function.expressions.iter().enumerate() {
            let target = expressions
                .get_mut(index)
                .ok_or_else(|| "Naga expression order changed during serialization".to_owned())?;
            self.replace_function_expression(expression, target)?;
        }
        self.replace_calls(
            &function.body,
            value
                .get_mut("body")
                .ok_or_else(|| "Naga function omitted body".to_owned())?,
        )?;
        Ok(value)
    }

    fn replace_type_field(
        &mut self,
        value: &mut Value,
        field: &str,
        ty: Handle<naga::Type>,
        index: usize,
    ) -> Result<(), String> {
        let id = self.ty(ty)?;
        let target = value
            .get_mut(field)
            .and_then(Value::as_array_mut)
            .and_then(|items| items.get_mut(index))
            .ok_or_else(|| format!("Naga function omitted {field}"))?;
        set_json_field(target, "ty", id)
    }

    fn replace_function_expression(
        &mut self,
        expression: &Expression,
        value: &mut Value,
    ) -> Result<(), String> {
        match expression {
            Expression::Constant(item) => set_tuple(value, "Constant", self.constant(*item)?),
            Expression::Override(item) => set_tuple(value, "Override", self.override_node(*item)?),
            Expression::GlobalVariable(item) => {
                set_tuple(value, "GlobalVariable", self.global(*item)?)
            }
            Expression::ZeroValue(ty) => set_tuple(value, "ZeroValue", self.ty(*ty)?),
            Expression::Compose { ty, .. } => set_field(value, "Compose", "ty", self.ty(*ty)?),
            Expression::AtomicResult { ty, .. }
            | Expression::WorkGroupUniformLoadResult { ty }
            | Expression::SubgroupOperationResult { ty } => {
                set_variant_field(value, "ty", self.ty(*ty)?)
            }
            Expression::CallResult(item) => {
                set_tuple(value, "CallResult", self.function_handle(*item)?)
            }
            // These variants only hold function-local handles or scalar values.
            Expression::Literal(_)
            | Expression::Access { .. }
            | Expression::AccessIndex { .. }
            | Expression::Splat { .. }
            | Expression::Swizzle { .. }
            | Expression::FunctionArgument(_)
            | Expression::LocalVariable(_)
            | Expression::Load { .. }
            | Expression::ImageSample { .. }
            | Expression::ImageLoad { .. }
            | Expression::ImageQuery { .. }
            | Expression::Unary { .. }
            | Expression::Binary { .. }
            | Expression::Select { .. }
            | Expression::Derivative { .. }
            | Expression::Relational { .. }
            | Expression::Math { .. }
            | Expression::As { .. }
            | Expression::ArrayLength(_)
            | Expression::RayQueryProceedResult
            | Expression::RayQueryGetIntersection { .. }
            | Expression::RayQueryVertexPositions { .. }
            | Expression::SubgroupBallotResult
            | Expression::CooperativeLoad { .. }
            | Expression::CooperativeMultiplyAdd { .. } => Ok(()),
        }
    }

    fn function_handle(&mut self, handle: Handle<Function>) -> Result<usize, String> {
        let module = self.module;
        self.function(Ref::Function(handle.index()), &module.functions[handle])
    }

    fn replace_calls(&mut self, block: &Block, value: &mut Value) -> Result<(), String> {
        let statements = value
            .as_array_mut()
            .ok_or_else(|| "Naga block serialization is not an array".to_owned())?;
        let original = std::mem::take(statements);
        for (statement, mut target) in block.iter().zip(original) {
            let value = &mut target;
            match statement {
                Statement::Call { function, .. } => {
                    set_field(value, "Call", "function", self.function_handle(*function)?)?
                }
                Statement::Block(inner) => {
                    self.replace_calls(inner, object_variant_mut(value, "Block")?)?
                }
                Statement::If { accept, reject, .. } => {
                    let item = object_variant_mut(value, "If")?;
                    self.replace_calls(accept, item.get_mut("accept").unwrap())?;
                    self.replace_calls(reject, item.get_mut("reject").unwrap())?;
                }
                Statement::Switch { cases, .. } => {
                    let json_cases = object_variant_mut(value, "Switch")?
                        .get_mut("cases")
                        .and_then(Value::as_array_mut)
                        .ok_or_else(|| "Naga switch omitted cases".to_owned())?;
                    for (case, item) in cases.iter().zip(json_cases) {
                        self.replace_calls(&case.body, item.get_mut("body").unwrap())?;
                    }
                }
                Statement::Loop {
                    body, continuing, ..
                } => {
                    let item = object_variant_mut(value, "Loop")?;
                    self.replace_calls(body, item.get_mut("body").unwrap())?;
                    self.replace_calls(continuing, item.get_mut("continuing").unwrap())?;
                }
                // Lowering can leave an empty emit after an implicit scalar splat.
                Statement::Emit(range) if range.index_range().is_empty() => continue,
                Statement::Emit(_)
                | Statement::Break
                | Statement::Continue
                | Statement::Return { .. }
                | Statement::Kill
                | Statement::ControlBarrier(_)
                | Statement::MemoryBarrier(_)
                | Statement::Store { .. }
                | Statement::ImageStore { .. }
                | Statement::Atomic { .. }
                | Statement::ImageAtomic { .. }
                | Statement::WorkGroupUniformLoad { .. }
                | Statement::RayQuery { .. }
                | Statement::RayPipelineFunction(_)
                | Statement::SubgroupBallot { .. }
                | Statement::SubgroupGather { .. }
                | Statement::SubgroupCollectiveOperation { .. }
                | Statement::CooperativeStore { .. } => {}
            }
            statements.push(target);
        }
        Ok(())
    }
}
