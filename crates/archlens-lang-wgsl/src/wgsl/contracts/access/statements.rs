use std::collections::BTreeSet;

use naga::{
    Handle,
    ir::{AtomicFunction, Function, GlobalVariable, Statement},
};

use super::AccessCollector;

pub(super) fn walk_control_statement(
    collector: &mut AccessCollector<'_>,
    func: &Function,
    stmt: &Statement,
    arg_origins: &[BTreeSet<Handle<GlobalVariable>>],
    seen: &mut BTreeSet<usize>,
    call_stack: &mut Vec<Handle<Function>>,
) {
    match stmt {
        Statement::Emit(range) => {
            for expr in range.clone() {
                collector.walk_expr(func, expr, arg_origins, seen);
            }
        }
        Statement::Block(nested) => {
            collector.walk_block(func, nested, arg_origins, seen, call_stack);
        }
        Statement::If {
            condition,
            accept,
            reject,
        } => {
            collector.walk_expr(func, *condition, arg_origins, seen);
            collector.walk_block(func, accept, arg_origins, seen, call_stack);
            collector.walk_block(func, reject, arg_origins, seen, call_stack);
        }
        Statement::Switch { selector, cases } => {
            collector.walk_expr(func, *selector, arg_origins, seen);
            for case in cases {
                collector.walk_block(func, &case.body, arg_origins, seen, call_stack);
            }
        }
        Statement::Loop {
            body,
            continuing,
            break_if,
        } => {
            collector.walk_block(func, body, arg_origins, seen, call_stack);
            collector.walk_block(func, continuing, arg_origins, seen, call_stack);
            if let Some(cond) = break_if {
                collector.walk_expr(func, *cond, arg_origins, seen);
            }
        }
        Statement::Return { value: Some(v) } => {
            collector.walk_expr(func, *v, arg_origins, seen);
        }
        _ => {}
    }
}

pub(super) fn walk_memory_statement(
    collector: &mut AccessCollector<'_>,
    func: &Function,
    stmt: &Statement,
    arg_origins: &[BTreeSet<Handle<GlobalVariable>>],
    seen: &mut BTreeSet<usize>,
    call_stack: &mut Vec<Handle<Function>>,
) {
    match stmt {
        Statement::Store { pointer, value } => {
            collector.mark(func, *pointer, arg_origins, false, true);
            collector.walk_expr(func, *pointer, arg_origins, seen);
            collector.walk_expr(func, *value, arg_origins, seen);
        }
        Statement::ImageStore {
            image,
            coordinate,
            array_index,
            value,
        } => {
            collector.mark(func, *image, arg_origins, false, true);
            collector.walk_expr(func, *image, arg_origins, seen);
            collector.walk_expr(func, *coordinate, arg_origins, seen);
            if let Some(idx) = array_index {
                collector.walk_expr(func, *idx, arg_origins, seen);
            }
            collector.walk_expr(func, *value, arg_origins, seen);
        }
        Statement::Atomic {
            pointer,
            fun,
            value,
            ..
        } => {
            collector.mark(func, *pointer, arg_origins, true, true);
            collector.walk_expr(func, *pointer, arg_origins, seen);
            collector.walk_expr(func, *value, arg_origins, seen);
            if let AtomicFunction::Exchange { compare: Some(cmp) } = fun {
                collector.walk_expr(func, *cmp, arg_origins, seen);
            }
        }
        Statement::ImageAtomic {
            image,
            coordinate,
            array_index,
            fun,
            value,
        } => {
            collector.mark(func, *image, arg_origins, true, true);
            collector.walk_expr(func, *image, arg_origins, seen);
            collector.walk_expr(func, *coordinate, arg_origins, seen);
            if let Some(idx) = array_index {
                collector.walk_expr(func, *idx, arg_origins, seen);
            }
            collector.walk_expr(func, *value, arg_origins, seen);
            if let AtomicFunction::Exchange { compare: Some(cmp) } = fun {
                collector.walk_expr(func, *cmp, arg_origins, seen);
            }
        }
        Statement::WorkGroupUniformLoad { pointer, .. } => {
            collector.walk_expr(func, *pointer, arg_origins, seen);
        }
        Statement::Call {
            function,
            arguments,
            ..
        } => {
            for &arg in arguments {
                collector.walk_expr(func, arg, arg_origins, seen);
            }
            if !call_stack.contains(function) {
                let callee_origins = arguments
                    .iter()
                    .map(|&arg| super::resolve_origins(func, arg, arg_origins))
                    .collect::<Vec<_>>();
                call_stack.push(*function);
                collector.walk_function(
                    &collector.module.functions[*function],
                    &callee_origins,
                    call_stack,
                );
                call_stack.pop();
            }
        }
        _ => {}
    }
}
