use std::collections::{BTreeMap, BTreeSet};

use naga::{
    Handle, Module,
    ir::{
        Block, Expression, Function, GatherMode, GlobalVariable, RayPipelineFunction,
        RayQueryFunction, Statement,
    },
};

use super::interface::EntryAccessFact;

mod expressions;
mod statements;

#[derive(Clone, Copy, Default)]
struct AccessFlags {
    read: bool,
    write: bool,
}

impl AccessFlags {
    fn as_str(self) -> Option<&'static str> {
        match (self.read, self.write) {
            (true, true) => Some("read_write"),
            (false, true) => Some("write"),
            (true, false) => Some("read"),
            (false, false) => None,
        }
    }
}

fn resolve_origins(
    func: &Function,
    expr: Handle<Expression>,
    arg_origins: &[BTreeSet<Handle<GlobalVariable>>],
) -> BTreeSet<Handle<GlobalVariable>> {
    fn inner(
        func: &Function,
        expr: Handle<Expression>,
        arg_origins: &[BTreeSet<Handle<GlobalVariable>>],
        seen: &mut BTreeSet<usize>,
        out: &mut BTreeSet<Handle<GlobalVariable>>,
    ) {
        if !seen.insert(expr.index()) {
            return;
        }
        let Ok(node) = func.expressions.try_get(expr) else {
            return;
        };
        match *node {
            Expression::GlobalVariable(gv) => {
                out.insert(gv);
            }
            Expression::FunctionArgument(idx) => {
                if let Some(origins) = arg_origins.get(idx as usize) {
                    out.extend(origins.iter().copied());
                }
            }
            Expression::Access { base, .. } | Expression::AccessIndex { base, .. } => {
                inner(func, base, arg_origins, seen, out);
            }
            _ => {}
        }
    }
    let mut out = BTreeSet::new();
    inner(func, expr, arg_origins, &mut BTreeSet::new(), &mut out);
    out
}

pub(super) struct AccessCollector<'a> {
    module: &'a Module,
    accesses: BTreeMap<usize, (Handle<GlobalVariable>, AccessFlags)>,
}

impl<'a> AccessCollector<'a> {
    pub(super) fn new(module: &'a Module) -> Self {
        Self {
            module,
            accesses: BTreeMap::new(),
        }
    }

    fn mark(
        &mut self,
        func: &Function,
        expr: Handle<Expression>,
        arg_origins: &[BTreeSet<Handle<GlobalVariable>>],
        read: bool,
        write: bool,
    ) {
        for gv in resolve_origins(func, expr, arg_origins) {
            let entry = self
                .accesses
                .entry(gv.index())
                .or_insert((gv, AccessFlags::default()));
            entry.1.read |= read;
            entry.1.write |= write;
        }
    }

    fn walk_expr(
        &mut self,
        func: &Function,
        expr_handle: Handle<Expression>,
        arg_origins: &[BTreeSet<Handle<GlobalVariable>>],
        seen: &mut BTreeSet<usize>,
    ) {
        if !seen.insert(expr_handle.index()) {
            return;
        }
        let Ok(expr) = func.expressions.try_get(expr_handle) else {
            return;
        };
        expressions::walk_expr_image_accesses(self, func, expr, arg_origins, seen);
        expressions::walk_expr_composites(self, func, expr, arg_origins, seen);
        self.walk_expr_other(func, expr, arg_origins, seen);
    }

    fn walk_expr_other(
        &mut self,
        func: &Function,
        expr: &Expression,
        arg_origins: &[BTreeSet<Handle<GlobalVariable>>],
        seen: &mut BTreeSet<usize>,
    ) {
        match *expr {
            Expression::RayQueryVertexPositions { query, .. }
            | Expression::RayQueryGetIntersection { query, .. } => {
                self.walk_expr(func, query, arg_origins, seen);
            }
            Expression::CooperativeLoad { data, .. } => {
                self.walk_expr(func, data.pointer, arg_origins, seen);
                self.walk_expr(func, data.stride, arg_origins, seen);
            }
            Expression::CooperativeMultiplyAdd { a, b, c } => {
                self.walk_expr(func, a, arg_origins, seen);
                self.walk_expr(func, b, arg_origins, seen);
                self.walk_expr(func, c, arg_origins, seen);
            }
            _ => {}
        }
    }

    fn walk_block(
        &mut self,
        func: &Function,
        block: &Block,
        arg_origins: &[BTreeSet<Handle<GlobalVariable>>],
        seen: &mut BTreeSet<usize>,
        call_stack: &mut Vec<Handle<Function>>,
    ) {
        for stmt in block.iter() {
            match stmt {
                Statement::Emit(_)
                | Statement::Block(_)
                | Statement::If { .. }
                | Statement::Switch { .. }
                | Statement::Loop { .. }
                | Statement::Return { value: Some(_) } => {
                    statements::walk_control_statement(
                        self,
                        func,
                        stmt,
                        arg_origins,
                        seen,
                        call_stack,
                    );
                }
                Statement::Store { .. }
                | Statement::ImageStore { .. }
                | Statement::Atomic { .. }
                | Statement::ImageAtomic { .. }
                | Statement::WorkGroupUniformLoad { .. }
                | Statement::Call { .. } => {
                    statements::walk_memory_statement(
                        self,
                        func,
                        stmt,
                        arg_origins,
                        seen,
                        call_stack,
                    );
                }
                Statement::RayQuery { .. }
                | Statement::RayPipelineFunction(RayPipelineFunction::TraceRay { .. }) => {
                    self.walk_ray_statement(func, stmt, arg_origins, seen);
                }
                Statement::SubgroupBallot {
                    predicate: Some(_), ..
                }
                | Statement::SubgroupGather { .. }
                | Statement::SubgroupCollectiveOperation { .. }
                | Statement::CooperativeStore { .. } => {
                    self.walk_subgroup_statement(func, stmt, arg_origins, seen);
                }
                _ => {}
            }
        }
    }

    fn walk_ray_statement(
        &mut self,
        func: &Function,
        stmt: &Statement,
        arg_origins: &[BTreeSet<Handle<GlobalVariable>>],
        seen: &mut BTreeSet<usize>,
    ) {
        match stmt {
            Statement::RayQuery { query, fun } => {
                self.walk_expr(func, *query, arg_origins, seen);
                match *fun {
                    RayQueryFunction::Initialize {
                        acceleration_structure,
                        descriptor,
                    } => {
                        self.mark(func, acceleration_structure, arg_origins, true, false);
                        self.walk_expr(func, acceleration_structure, arg_origins, seen);
                        self.walk_expr(func, descriptor, arg_origins, seen);
                    }
                    RayQueryFunction::GenerateIntersection { hit_t } => {
                        self.walk_expr(func, hit_t, arg_origins, seen);
                    }
                    _ => {}
                }
            }
            Statement::RayPipelineFunction(RayPipelineFunction::TraceRay {
                acceleration_structure,
                descriptor,
                payload,
            }) => {
                self.mark(func, *acceleration_structure, arg_origins, true, false);
                self.walk_expr(func, *acceleration_structure, arg_origins, seen);
                self.walk_expr(func, *descriptor, arg_origins, seen);
                self.walk_expr(func, *payload, arg_origins, seen);
            }
            _ => {}
        }
    }

    fn walk_subgroup_statement(
        &mut self,
        func: &Function,
        stmt: &Statement,
        arg_origins: &[BTreeSet<Handle<GlobalVariable>>],
        seen: &mut BTreeSet<usize>,
    ) {
        match stmt {
            Statement::SubgroupBallot {
                predicate: Some(pred),
                ..
            } => {
                self.walk_expr(func, *pred, arg_origins, seen);
            }
            Statement::SubgroupGather { mode, argument, .. } => {
                self.walk_expr(func, *argument, arg_origins, seen);
                match *mode {
                    GatherMode::Broadcast(h)
                    | GatherMode::Shuffle(h)
                    | GatherMode::ShuffleDown(h)
                    | GatherMode::ShuffleUp(h)
                    | GatherMode::ShuffleXor(h)
                    | GatherMode::QuadBroadcast(h) => {
                        self.walk_expr(func, h, arg_origins, seen);
                    }
                    _ => {}
                }
            }
            Statement::SubgroupCollectiveOperation { argument, .. } => {
                self.walk_expr(func, *argument, arg_origins, seen);
            }
            Statement::CooperativeStore { target, data } => {
                self.walk_expr(func, *target, arg_origins, seen);
                self.walk_expr(func, data.pointer, arg_origins, seen);
                self.walk_expr(func, data.stride, arg_origins, seen);
            }
            _ => {}
        }
    }

    pub(super) fn walk_function(
        &mut self,
        func: &Function,
        arg_origins: &[BTreeSet<Handle<GlobalVariable>>],
        call_stack: &mut Vec<Handle<Function>>,
    ) {
        let mut seen = BTreeSet::new();
        self.walk_block(func, &func.body, arg_origins, &mut seen, call_stack);
    }

    pub(super) fn finish(self) -> Vec<EntryAccessFact> {
        let mut facts = self
            .accesses
            .into_values()
            .filter_map(|(gv_handle, flags)| {
                let access = flags.as_str()?;
                let gv = &self.module.global_variables[gv_handle];
                let rb = gv.binding?;
                Some(EntryAccessFact {
                    group: rb.group,
                    binding: rb.binding,
                    name: gv.name.clone(),
                    access,
                })
            })
            .collect::<Vec<_>>();
        facts.sort_by_key(|item| (item.group, item.binding));
        facts
    }
}
