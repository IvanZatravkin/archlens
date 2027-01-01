//! @feature rust-and-wgsl-analysis

use std::collections::BTreeSet;

use naga::{
    Handle, Span,
    ir::{Block, Expression, Function, Statement},
};
use serde::Serialize;

use archlens_types::NAGA_VERSION;

mod budget;
mod contracts;
mod entry_spans;
mod equivalence;
mod wesl_compile;
pub(crate) mod wesl_imports;

#[derive(Serialize)]
pub(crate) struct SpanFact {
    pub(crate) start: u32,
    pub(crate) end: u32,
}

impl From<Span> for SpanFact {
    fn from(span: Span) -> Self {
        match span.to_range() {
            Some(range) => Self {
                start: range.start as u32,
                end: range.end as u32,
            },
            None => Self { start: 0, end: 0 },
        }
    }
}

#[derive(Serialize)]
struct FunctionFact {
    name: Option<String>,
    span: SpanFact,
    stage: Option<&'static str>,
    location_derived: bool,
    is_trivial: bool,
    calls: Vec<CallFact>,
    canonical_kind: &'static str,
    canonical_version: &'static str,
    canonical_certainty: &'static str,
    canonical_form: String,
    helper_equivalence_version: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    helper_equivalence_form: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    helper_equivalence_error: Option<String>,
}

#[derive(Serialize)]
struct CallFact {
    callee: Option<String>,
    target: Option<String>,
    call_kind: &'static str,
    span: SpanFact,
}

#[derive(Serialize)]
struct ParseSuccess {
    backend: &'static str,
    version: &'static str,
    helper_equivalence_version: &'static str,
    functions: Vec<FunctionFact>,
    bindings: Vec<contracts::BindingFact>,
    structs: Vec<contracts::StructFact>,
    entry_points: Vec<contracts::EntryPointFact>,
}

#[derive(Serialize)]
struct ParseFailure {
    backend: &'static str,
    version: &'static str,
    error: String,
    message: String,
    error_spans: Vec<SpanFact>,
}

fn call_name(source: &str, span: Span) -> Option<String> {
    let text = source.get(span.to_range()?)?.trim_start();
    let name_end = text
        .char_indices()
        .find_map(|(offset, character)| {
            (character != '_' && !unicode_ident::is_xid_continue(character)).then_some(offset)
        })
        .unwrap_or(text.len());
    if name_end == 0 {
        return None;
    }
    let name = &text[..name_end];
    let mut tail = text[name_end..].trim_start();
    if tail.starts_with('<') {
        let mut depth = 0;
        let close = tail.char_indices().find_map(|(offset, character)| {
            match character {
                '<' => depth += 1,
                '>' => depth -= 1,
                _ => {}
            }
            (depth == 0).then_some(offset + character.len_utf8())
        })?;
        tail = tail[close..].trim_start();
    }
    (tail.is_empty() || tail.starts_with('(')).then(|| name.to_owned())
}

fn add_call(
    source: &str,
    span: Span,
    call_kind: &'static str,
    target: Option<String>,
    output: &mut Vec<CallFact>,
) {
    output.push(CallFact {
        callee: call_name(source, span),
        target,
        call_kind,
        span: span.into(),
    });
}

fn calls_in_block(block: &Block, module: &naga::Module, source: &str, output: &mut Vec<CallFact>) {
    for (statement, span) in block.span_iter() {
        match statement {
            Statement::Call { function, .. } => add_call(
                source,
                *span,
                "user",
                module.functions[*function].name.clone(),
                output,
            ),
            Statement::Block(nested) => calls_in_block(nested, module, source, output),
            Statement::If { accept, reject, .. } => {
                calls_in_block(accept, module, source, output);
                calls_in_block(reject, module, source, output);
            }
            Statement::Switch { cases, .. } => {
                for case in cases {
                    calls_in_block(&case.body, module, source, output);
                }
            }
            Statement::Loop {
                body, continuing, ..
            } => {
                calls_in_block(body, module, source, output);
                calls_in_block(continuing, module, source, output);
            }
            Statement::ControlBarrier(_)
            | Statement::MemoryBarrier(_)
            | Statement::ImageStore { .. }
            | Statement::Atomic { .. }
            | Statement::ImageAtomic { .. }
            | Statement::WorkGroupUniformLoad { .. }
            | Statement::RayQuery { .. }
            | Statement::RayPipelineFunction(_)
            | Statement::SubgroupBallot { .. }
            | Statement::SubgroupGather { .. }
            | Statement::SubgroupCollectiveOperation { .. } => {
                add_call(source, *span, "builtin", None, output);
            }
            _ => {}
        }
    }
}

fn call_kind(expression: &naga::Expression) -> Option<&'static str> {
    use naga::Expression;
    match expression {
        Expression::Compose { .. }
        | Expression::Splat { .. }
        | Expression::ZeroValue(_)
        | Expression::As { .. } => Some("constructor"),
        Expression::Select { .. }
        | Expression::ImageSample { .. }
        | Expression::ImageLoad { .. }
        | Expression::ImageQuery { .. }
        | Expression::Derivative { .. }
        | Expression::Relational { .. }
        | Expression::Math { .. }
        | Expression::ArrayLength(_)
        | Expression::RayQueryVertexPositions { .. }
        | Expression::RayQueryProceedResult
        | Expression::RayQueryGetIntersection { .. }
        | Expression::SubgroupBallotResult
        | Expression::SubgroupOperationResult { .. }
        | Expression::WorkGroupUniformLoadResult { .. }
        | Expression::CooperativeLoad { .. }
        | Expression::CooperativeMultiplyAdd { .. } => Some("builtin"),
        _ => None,
    }
}

fn calls_in_function(function: &Function, module: &naga::Module, source: &str) -> Vec<CallFact> {
    let mut calls = Vec::new();
    calls_in_block(&function.body, module, source, &mut calls);
    for (handle, expression) in function.expressions.iter() {
        let Some(kind) = call_kind(expression) else {
            continue;
        };
        let span = function.expressions.get_span(handle);
        if !span.is_defined() {
            calls.push(CallFact {
                callee: None,
                target: None,
                call_kind: "unknown",
                span: span.into(),
            });
        } else if call_name(source, span).is_some() {
            add_call(source, span, kind, None, &mut calls);
        } else {
            calls.push(CallFact {
                callee: None,
                target: None,
                call_kind: "unknown",
                span: span.into(),
            });
        }
    }
    calls.sort_by_key(|call| (call.span.start, call.span.end, call.call_kind));
    calls.dedup_by(|left, right| {
        left.span.start == right.span.start && left.span.end == right.span.end
    });
    calls
}

fn is_function_trivial(function: &Function) -> bool {
    let mut non_emit = Vec::new();
    flatten_non_emit_statements(&function.body, &mut non_emit);
    if non_emit.is_empty() {
        return true;
    }
    if non_emit.len() == 1 {
        return match non_emit[0] {
            Statement::Return { value: None } => true,
            Statement::Return { value: Some(value) } => {
                is_trivial_expr(function, *value, &mut BTreeSet::new())
            }
            _ => false,
        };
    }
    if non_emit.len() == 2
        && let (
            Statement::Call {
                arguments,
                result: Some(call_result),
                ..
            },
            Statement::Return {
                value: Some(returned),
            },
        ) = (non_emit[0], non_emit[1])
    {
        return *returned == *call_result
            && arguments
                .iter()
                .all(|argument| is_trivial_expr(function, *argument, &mut BTreeSet::new()));
    }
    false
}

fn flatten_non_emit_statements<'a>(block: &'a Block, output: &mut Vec<&'a Statement>) {
    for statement in block.iter() {
        match statement {
            Statement::Emit(_) => {}
            Statement::Block(inner) => flatten_non_emit_statements(inner, output),
            other => output.push(other),
        }
    }
}

fn is_trivial_expr(
    function: &Function,
    expression: Handle<Expression>,
    seen: &mut BTreeSet<usize>,
) -> bool {
    if !seen.insert(expression.index()) {
        return true;
    }
    let Ok(node) = function.expressions.try_get(expression) else {
        return false;
    };
    match node {
        Expression::Literal(_)
        | Expression::Constant(_)
        | Expression::Override(_)
        | Expression::ZeroValue(_)
        | Expression::FunctionArgument(_)
        | Expression::GlobalVariable(_) => true,
        Expression::Load { pointer } | Expression::AccessIndex { base: pointer, .. } => {
            is_trivial_expr(function, *pointer, seen)
        }
        Expression::Splat { value, .. } => is_trivial_expr(function, *value, seen),
        Expression::Swizzle { vector, .. } => is_trivial_expr(function, *vector, seen),
        Expression::Compose { components, .. } => components
            .iter()
            .all(|component| is_trivial_expr(function, *component, seen)),
        _ => false,
    }
}

fn normalize_function(function: &Function) -> Function {
    let mut normalized = function.clone();
    normalized.name = None;
    for argument in &mut normalized.arguments {
        argument.name = None;
    }
    for (_, local) in normalized.local_variables.iter_mut() {
        local.name = None;
    }
    normalized.named_expressions.clear();
    normalized
}

fn canonical_form(function: &Function) -> String {
    let normalized = normalize_function(function);
    format!(
        "{{\"kind\":\"naga-ir\",\"version\":\"{NAGA_VERSION}\",\"function\":{}}}",
        serde_json::to_string(&normalized).expect("Naga function IR must serialize to JSON")
    )
}

// @topic wgsl-shader-analysis
pub fn parse_wgsl_source(source: &str) -> String {
    parse_with_helper_budget(source, budget::HELPER_EQUIVALENCE_OUTPUT_BUDGET)
}

// @topic wgsl-shader-analysis
pub fn compile_wesl_json(input: &[u8]) -> String {
    wesl_compile::compile(input)
}

fn parse_with_helper_budget(source: &str, mut helper_budget: usize) -> String {
    match naga::front::wgsl::parse_str(source) {
        Ok(module) => {
            let mut functions = module
                .functions
                .iter()
                .map(|(handle, function)| {
                    let calls = calls_in_function(function, &module, source);
                    let (helper_equivalence_form, helper_equivalence_error) =
                        budget::helper_fields(&module, function, &mut helper_budget);
                    FunctionFact {
                        name: function.name.clone(),
                        span: module.functions.get_span(handle).into(),
                        stage: None,
                        location_derived: false,
                        is_trivial: is_function_trivial(function),
                        calls,
                        canonical_kind: "naga-ir",
                        canonical_version: NAGA_VERSION,
                        canonical_certainty: "structural (IR)",
                        canonical_form: canonical_form(function),
                        helper_equivalence_version: equivalence::VERSION.as_str(),
                        helper_equivalence_form,
                        helper_equivalence_error,
                    }
                })
                .collect::<Vec<_>>();
            let spans = entry_spans::entry_point_spans(source, &module.entry_points);
            functions.extend(module.entry_points.iter().zip(spans).map(|(entry, span)| {
                let calls = calls_in_function(&entry.function, &module, source);
                let (helper_equivalence_form, helper_equivalence_error) =
                    budget::helper_fields(&module, &entry.function, &mut helper_budget);
                FunctionFact {
                    name: Some(entry.name.clone()),
                    // A derived location is reported as a gap, never as a declaration.
                    location_derived: span.is_none(),
                    span: span.unwrap_or(SpanFact { start: 0, end: 0 }),
                    stage: Some(contracts::stage_str(entry.stage)),
                    is_trivial: is_function_trivial(&entry.function),
                    calls,
                    canonical_kind: "naga-ir",
                    canonical_version: NAGA_VERSION,
                    canonical_certainty: "structural (IR)",
                    canonical_form: canonical_form(&entry.function),
                    helper_equivalence_version: equivalence::VERSION.as_str(),
                    helper_equivalence_form,
                    helper_equivalence_error,
                }
            }));
            let extracted = contracts::extract_contracts(&module);
            serde_json::to_string(&ParseSuccess {
                backend: "naga-ir",
                version: NAGA_VERSION,
                helper_equivalence_version: equivalence::VERSION.as_str(),
                functions,
                bindings: extracted.bindings,
                structs: extracted.structs,
                entry_points: extracted.entry_points,
            })
            .unwrap_or_else(|error| {
                format!(
                    "{{\"error\":{}}}",
                    serde_json::to_string(&error.to_string()).unwrap()
                )
            })
        }
        Err(error) => serde_json::to_string(&ParseFailure {
            backend: "naga-ir",
            version: NAGA_VERSION,
            error: error.emit_to_string(source),
            message: error.to_string(),
            error_spans: error
                .labels()
                .filter_map(|(span, _)| {
                    span.to_range().map(|range| SpanFact {
                        start: range.start as u32,
                        end: range.end as u32,
                    })
                })
                .collect(),
        })
        .unwrap_or_else(|_| "{\"error\":\"WGSL parse failed\"}".to_owned()),
    }
}

#[cfg(test)]
mod tests;
