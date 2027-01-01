use std::collections::BTreeSet;

use naga::{
    Handle,
    ir::{Expression, Function, GlobalVariable, ImageQuery, SampleLevel},
};

use super::AccessCollector;

pub(super) fn walk_expr_image_accesses(
    collector: &mut AccessCollector<'_>,
    func: &Function,
    expr: &Expression,
    arg_origins: &[BTreeSet<Handle<GlobalVariable>>],
    seen: &mut BTreeSet<usize>,
) {
    match *expr {
        Expression::Load { pointer } => {
            collector.mark(func, pointer, arg_origins, true, false);
            collector.walk_expr(func, pointer, arg_origins, seen);
        }
        Expression::ImageLoad {
            image,
            coordinate,
            array_index,
            sample,
            level,
        } => {
            collector.mark(func, image, arg_origins, true, false);
            collector.walk_expr(func, image, arg_origins, seen);
            collector.walk_expr(func, coordinate, arg_origins, seen);
            if let Some(idx) = array_index {
                collector.walk_expr(func, idx, arg_origins, seen);
            }
            if let Some(s) = sample {
                collector.walk_expr(func, s, arg_origins, seen);
            }
            if let Some(l) = level {
                collector.walk_expr(func, l, arg_origins, seen);
            }
        }
        Expression::ImageSample {
            image,
            sampler,
            coordinate,
            array_index,
            offset,
            level,
            depth_ref,
            ..
        } => {
            collector.mark(func, image, arg_origins, true, false);
            collector.mark(func, sampler, arg_origins, true, false);
            collector.walk_expr(func, image, arg_origins, seen);
            collector.walk_expr(func, sampler, arg_origins, seen);
            collector.walk_expr(func, coordinate, arg_origins, seen);
            if let Some(idx) = array_index {
                collector.walk_expr(func, idx, arg_origins, seen);
            }
            if let Some(off) = offset {
                collector.walk_expr(func, off, arg_origins, seen);
            }
            match level {
                SampleLevel::Exact(e) | SampleLevel::Bias(e) => {
                    collector.walk_expr(func, e, arg_origins, seen);
                }
                SampleLevel::Gradient { x, y } => {
                    collector.walk_expr(func, x, arg_origins, seen);
                    collector.walk_expr(func, y, arg_origins, seen);
                }
                SampleLevel::Auto | SampleLevel::Zero => {}
            }
            if let Some(depth) = depth_ref {
                collector.walk_expr(func, depth, arg_origins, seen);
            }
        }
        Expression::ImageQuery { image, query } => {
            collector.walk_expr(func, image, arg_origins, seen);
            if let ImageQuery::Size { level: Some(l) } = query {
                collector.walk_expr(func, l, arg_origins, seen);
            }
        }
        Expression::ArrayLength(pointer) => {
            collector.walk_expr(func, pointer, arg_origins, seen);
        }
        _ => {}
    }
}

pub(super) fn walk_expr_composites(
    collector: &mut AccessCollector<'_>,
    func: &Function,
    expr: &Expression,
    arg_origins: &[BTreeSet<Handle<GlobalVariable>>],
    seen: &mut BTreeSet<usize>,
) {
    match *expr {
        Expression::Compose { ref components, .. } => {
            for &component in components {
                collector.walk_expr(func, component, arg_origins, seen);
            }
        }
        Expression::Access { base, index } => {
            collector.walk_expr(func, base, arg_origins, seen);
            collector.walk_expr(func, index, arg_origins, seen);
        }
        Expression::AccessIndex { base, .. } => {
            collector.walk_expr(func, base, arg_origins, seen);
        }
        Expression::Splat { value, .. } => {
            collector.walk_expr(func, value, arg_origins, seen);
        }
        Expression::Swizzle { vector, .. } => {
            collector.walk_expr(func, vector, arg_origins, seen);
        }
        Expression::Unary { expr: inner, .. }
        | Expression::Derivative { expr: inner, .. }
        | Expression::As { expr: inner, .. } => {
            collector.walk_expr(func, inner, arg_origins, seen);
        }
        Expression::Binary { left, right, .. } => {
            collector.walk_expr(func, left, arg_origins, seen);
            collector.walk_expr(func, right, arg_origins, seen);
        }
        Expression::Select {
            condition,
            accept,
            reject,
        } => {
            collector.walk_expr(func, condition, arg_origins, seen);
            collector.walk_expr(func, accept, arg_origins, seen);
            collector.walk_expr(func, reject, arg_origins, seen);
        }
        Expression::Relational { argument, .. } => {
            collector.walk_expr(func, argument, arg_origins, seen);
        }
        Expression::Math {
            arg,
            arg1,
            arg2,
            arg3,
            ..
        } => {
            collector.walk_expr(func, arg, arg_origins, seen);
            for extra in [arg1, arg2, arg3].into_iter().flatten() {
                collector.walk_expr(func, extra, arg_origins, seen);
            }
        }
        _ => {}
    }
}
