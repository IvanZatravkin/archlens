use std::collections::{HashMap, HashSet};

use archlens_core::model::{
    CallBinding, DecisionExpression, DecisionInput, FlowFunction, FlowSnapshot, Location,
};
use archlens_tsrs::TsSession;
use archlens_types::ts_types::{SymbolObservation, TypeScriptEvidence};
use archlens_types::{FileId, NodeId, SyntaxKind};
use indexmap::IndexMap;
use rustc_hash::FxHashMap;

use super::emit::FunctionEmitter;
use super::expressions::read_expression;
use super::operations::{ExpressionOperation, emit_expression_operations};
use super::parameters::FnContext;
use super::regions::DecisionRegion;
use super::statements::emit_statement;
use super::syntax::body_function;
use super::targets::{DeclIndex, resolve_call, source_rel_path};
use super::writes::collect_parameter_writes;

struct FunctionEntry {
    node: NodeId,
    fn_node: NodeId,
}

fn collect_definitions(
    session: &mut TsSession<'_>,
    decl_index: &DeclIndex<'_>,
    start: NodeId,
    definitions: &mut FxHashMap<NodeId, String>,
    named: &mut HashMap<String, String>,
    functions: &mut IndexMap<String, FunctionEntry>,
) {
    let mut stack = vec![start];
    while let Some(node) = stack.pop() {
        if let Some(decl) = decl_index.declaration_at(session, node) {
            let id = decl.decl_ref.logical_id();
            definitions.insert(node, id.clone());
            named
                .entry(id.clone())
                .or_insert_with(|| decl.decl_ref.qualified_name.clone());
            if let Some(fn_node) = body_function(session, node) {
                definitions.insert(fn_node, id.clone());
                functions.insert(id, FunctionEntry { node, fn_node });
            }
        }
        for child in session.ast().node_children(node).into_iter().rev() {
            stack.push(child);
        }
    }
}

fn build_fn_context(
    session: &mut TsSession<'_>,
    fn_node: Option<NodeId>,
) -> (FnContext, Vec<DecisionInput>, Vec<Option<NodeId>>) {
    let (context, inputs, param_inits) = FnContext::build(session, fn_node);
    let written = context
        .fn_body()
        .map(|body| collect_parameter_writes(session, body, &context))
        .unwrap_or_default();
    (context.with_written(written), inputs, param_inits)
}

struct ExtractionRefs<'a> {
    parse_errors: &'a HashSet<String>,
    call_sites: &'a HashMap<(String, u32, u32, String), &'a SymbolObservation>,
    decl_index: &'a DeclIndex<'a>,
    definitions: &'a FxHashMap<NodeId, String>,
    function_nodes: &'a IndexMap<String, NodeId>,
}

fn extract_function(
    session: &mut TsSession<'_>,
    id: &str,
    entry: &FunctionEntry,
    name: String,
    inputs: Vec<DecisionInput>,
    context: &FnContext,
    refs: &ExtractionRefs<'_>,
) -> FlowFunction {
    let location = Location::from(&session.node_span(entry.node));
    let unit = FlowFunction {
        id: id.to_string(),
        name,
        location,
        inputs,
        gates: Vec::new(),
        operations: Vec::new(),
        limits: Vec::new(),
    };
    let mut emitter = FunctionEmitter::new(
        context,
        refs.parse_errors,
        refs.call_sites,
        refs.decl_index,
        refs.definitions,
        refs.function_nodes,
        unit,
    );
    if let Some(body) = session.ast().node_body(entry.fn_node) {
        if session.read().node_kind(body) == SyntaxKind::Block {
            emit_statement(&mut emitter, session, body, &[], &DecisionRegion::root());
        } else {
            emit_expression_operations(
                &mut emitter,
                session,
                ExpressionOperation {
                    raw_e: body,
                    whole: body,
                    guards: &[],
                    region_state: &DecisionRegion::root(),
                    target: None,
                    is_return: true,
                },
            );
        }
    }
    emitter.add_observed_inputs();
    add_extraction_limits(session, entry, refs.parse_errors, &mut emitter);
    emitter.finish()
}

fn add_extraction_limits(
    session: &mut TsSession<'_>,
    entry: &FunctionEntry,
    parse_errors: &HashSet<String>,
    emitter: &mut FunctionEmitter<'_>,
) {
    if let Some(relative_path) = source_rel_path(session, entry.fn_node)
        && parse_errors.contains(&relative_path)
    {
        emitter.record_limit(
            "Source has syntactic diagnostics; extracted structure is partial and expression evaluation is disabled.",
        );
    }
    let parameters = session.ast().node_parameters(entry.fn_node);
    let has_destructured = parameters.into_iter().any(|parameter| {
        let name = session.ast().node_declaration_name(parameter);
        name.is_some_and(|name| session.read().node_kind(name) != SyntaxKind::Identifier)
    });
    if has_destructured {
        emitter.record_limit(
            "Destructured bindings are mapped to argument paths; binding defaults/rest semantics are not evaluated.",
        );
    }
}

struct CallCollector<'a> {
    definitions: &'a FxHashMap<NodeId, String>,
    functions: &'a IndexMap<String, FunctionEntry>,
    function_nodes: &'a IndexMap<String, NodeId>,
    call_sites: &'a HashMap<(String, u32, u32, String), &'a SymbolObservation>,
    decl_index: &'a DeclIndex<'a>,
    parse_errors: &'a HashSet<String>,
    fn_contexts: FxHashMap<Option<NodeId>, FnContext>,
    calls: Vec<CallBinding>,
}

fn collect_calls(
    session: &mut TsSession<'_>,
    start: NodeId,
    start_owner_id: &str,
    start_enclosing_fn: Option<NodeId>,
    start_nested: usize,
    collector: &mut CallCollector<'_>,
) {
    let mut stack = vec![(
        start,
        start_owner_id.to_string(),
        start_enclosing_fn,
        start_nested,
    )];
    while let Some((node, owner_id, enclosing_fn, nested)) = stack.pop() {
        let mut next_owner = owner_id;
        let mut next_fn = enclosing_fn;
        let mut next_nested = nested;
        if let Some(defined) = collector.definitions.get(&node)
            && let Some(entry) = collector.functions.get(defined)
        {
            next_owner = defined.clone();
            next_fn = Some(entry.fn_node);
            next_nested = 0;
        } else if session.read().node_kind(node).is_function_like() && Some(node) != enclosing_fn {
            next_nested += 1;
        }

        let kind = session.read().node_kind(node);
        if matches!(kind, SyntaxKind::CallExpression | SyntaxKind::NewExpression)
            && let Some(target_id) = resolve_call(
                session,
                collector.call_sites,
                collector.decl_index,
                collector.definitions,
                collector.function_nodes,
                node,
            )
        {
            let args = session.ast().node_call_arguments(node);
            let spread_from = args
                .iter()
                .position(|&arg| session.read().node_kind(arg) == SyntaxKind::SpreadElement)
                .map(|index| index as u32);
            let context = collector
                .fn_contexts
                .entry(next_fn)
                .or_insert_with(|| build_fn_context(session, next_fn).0);
            let arg_exprs: Vec<DecisionExpression> = args
                .into_iter()
                .map(|arg| read_expression(context, session, collector.parse_errors, arg, 0))
                .collect();
            let span = session.node_span(node);
            let site_location = Location::from(&span);
            let text = session.read().node_text(node);
            collector.calls.push(CallBinding {
                id: format!(
                    "{}:{}",
                    site_location.file,
                    site_location.start.unwrap_or(0)
                ),
                owner_id: next_owner.clone(),
                target_id,
                text,
                location: site_location,
                args: arg_exprs,
                spread_from,
                deferred: next_nested > 0,
            });
        }
        for child in session.ast().node_children(node).into_iter().rev() {
            stack.push((child, next_owner.clone(), next_fn, next_nested));
        }
    }
}

// @topic decision-gate-extraction
pub fn extract_decisions(
    session: &mut TsSession<'_>,
    evidence: &TypeScriptEvidence,
) -> FlowSnapshot {
    let decl_index = DeclIndex::new(&evidence.declarations);
    let mut call_sites: HashMap<(String, u32, u32, String), &SymbolObservation> = HashMap::new();
    for site in &evidence.symbol_sites {
        if site.kind == "call" || site.kind == "construct" {
            call_sites.insert(
                (
                    site.span.file.clone(),
                    site.span.start,
                    site.span.end,
                    site.kind.clone(),
                ),
                site,
            );
        }
    }
    let sources: Vec<FileId> = evidence
        .modules
        .iter()
        .filter_map(|module| session.file_for_path(&module.file))
        .collect();
    let mut parse_errors: HashSet<String> = HashSet::new();
    for &file_id in &sources {
        if !session.syntactic_diagnostics(file_id).is_empty() {
            parse_errors.insert(session.file_path(file_id));
        }
    }

    let mut definitions: FxHashMap<NodeId, String> = FxHashMap::default();
    let mut named: HashMap<String, String> = HashMap::new();
    // A JavaScript `Map`: the order found; a key set again keeps its place and takes the value.
    let mut functions: IndexMap<String, FunctionEntry> = IndexMap::new();
    for &file_id in &sources {
        let root = session.ast().file_root_node(file_id);
        collect_definitions(
            session,
            &decl_index,
            root,
            &mut definitions,
            &mut named,
            &mut functions,
        );
    }
    let function_nodes: IndexMap<String, NodeId> = functions
        .iter()
        .map(|(id, entry)| (id.clone(), entry.fn_node))
        .collect();

    let refs = ExtractionRefs {
        parse_errors: &parse_errors,
        call_sites: &call_sites,
        decl_index: &decl_index,
        definitions: &definitions,
        function_nodes: &function_nodes,
    };
    let mut snapshot = FlowSnapshot::default();
    let mut fn_contexts = FxHashMap::default();
    for (id, entry) in &functions {
        let (context, mut inputs, param_inits) = build_fn_context(session, Some(entry.fn_node));
        for (index, init) in param_inits.into_iter().enumerate() {
            if let Some(initializer) = init {
                let expression = read_expression(&context, session, &parse_errors, initializer, 0);
                if let Some(input) = inputs
                    .iter_mut()
                    .find(|input| input.key == index.to_string())
                {
                    input.default_value = Some(expression);
                }
            }
        }
        let name = named.get(id).cloned().unwrap_or_else(|| id.clone());
        let unit = extract_function(session, id, entry, name, inputs, &context, &refs);
        snapshot.functions.insert(id.clone(), unit);
        fn_contexts.insert(Some(entry.fn_node), context);
    }

    let mut collector = CallCollector {
        definitions: &definitions,
        functions: &functions,
        function_nodes: &function_nodes,
        call_sites: &call_sites,
        decl_index: &decl_index,
        parse_errors: &parse_errors,
        fn_contexts,
        calls: Vec::new(),
    };
    for &file_id in &sources {
        let root = session.ast().file_root_node(file_id);
        let owner_id = format!("{}#file", session.file_path(file_id));
        collect_calls(session, root, &owner_id, None, 0, &mut collector);
    }
    snapshot.calls = collector.calls;
    snapshot
}
