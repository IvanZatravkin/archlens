use std::collections::{HashMap, HashSet};

use archlens_core::model::{
    DecisionExpression, DecisionGate, DecisionInput, DecisionOperation, FlowFunction, Location,
    OperationCallback,
};
use archlens_tsrs::TsSession;
use archlens_types::ts_types::SymbolObservation;
use archlens_types::{NodeId, SyntaxKind};
use indexmap::IndexMap;
use rustc_hash::FxHashMap;

use super::expressions::read_expression;
use super::operations::{deferred_callbacks, operation_display_text, written_declaration_id};
use super::parameters::FnContext;
use super::regions::{
    DecisionRegion, DecisionSink, GateSpec, OperationSpec, OrderedLimitSet, TryRegionFactory,
    retained_guards,
};
use super::syntax::{unique_sorted, unwrap_expr};
use super::targets::{DeclIndex, resolve_call};

const MAX_DECISION_GATES: usize = 120;
const GATE_LIMIT_MESSAGE: &str =
    "Gate limit reached (120); source contains additional control structures.";
const MAX_DECISION_OPERATIONS: usize = 240;
const OPERATION_LIMIT_MESSAGE: &str =
    "Only the first 240 operation blocks are expanded; full declaration source remains available.";

pub(super) struct FunctionEmitter<'a> {
    ctx: &'a FnContext,
    parse_errors: &'a HashSet<String>,
    call_sites: &'a HashMap<(String, u32, u32, String), &'a SymbolObservation>,
    decl_index: &'a DeclIndex<'a>,
    definitions: &'a FxHashMap<NodeId, String>,
    functions: &'a IndexMap<String, NodeId>,
    unit: FlowFunction,
    limits: OrderedLimitSet,
    try_factory: TryRegionFactory,
}

impl<'a> FunctionEmitter<'a> {
    pub(super) fn new(
        ctx: &'a FnContext,
        parse_errors: &'a HashSet<String>,
        call_sites: &'a HashMap<(String, u32, u32, String), &'a SymbolObservation>,
        decl_index: &'a DeclIndex<'a>,
        definitions: &'a FxHashMap<NodeId, String>,
        functions: &'a IndexMap<String, NodeId>,
        unit: FlowFunction,
    ) -> Self {
        Self {
            ctx,
            parse_errors,
            call_sites,
            decl_index,
            definitions,
            functions,
            unit,
            limits: OrderedLimitSet::new(),
            try_factory: TryRegionFactory::new(),
        }
    }

    pub(super) fn gate_count(&self) -> usize {
        self.unit.gates.len()
    }

    pub(super) fn gate_id(&self, index: usize) -> Option<String> {
        self.unit.gates.get(index).map(|gate| gate.id.clone())
    }

    pub(super) fn can_emit_statement(&mut self) -> bool {
        if self.unit.gates.len() >= MAX_DECISION_GATES {
            self.limits.add(GATE_LIMIT_MESSAGE);
            false
        } else {
            true
        }
    }

    pub(super) fn record_limit(&mut self, message: &str) {
        self.limits.add(message);
    }

    pub(super) fn next_try_regions(
        &mut self,
        parent: &DecisionRegion,
    ) -> (DecisionRegion, DecisionRegion, DecisionRegion) {
        self.try_factory.next(parent)
    }

    pub(super) fn emit_gate(
        &mut self,
        session: &mut TsSession<'_>,
        spec: GateSpec<'_>,
    ) -> Option<String> {
        if self.unit.gates.len() >= MAX_DECISION_GATES {
            self.limits.add(GATE_LIMIT_MESSAGE);
            return None;
        }
        let cond_span = session.node_span(spec.condition);
        let cond_loc = Location::from(&cond_span);
        let mut expr = read_expression(self.ctx, session, self.parse_errors, spec.condition, 0);
        if spec.op == Some("??") {
            let refs = expr.refs.clone();
            let text = format!(
                "{} is null or undefined",
                session.read().node_text(spec.condition)
            );
            expr = DecisionExpression {
                kind: "unary".to_string(),
                text,
                refs,
                location: cond_loc.clone(),
                value: None,
                parameter: None,
                path: None,
                optional_access: None,
                op: Some("nullish".to_string()),
                operands: Some(vec![expr]),
                fields: None,
                reason: None,
            };
        }
        let id = format!("g{}", self.unit.gates.len());
        let parents = retained_guards(&self.unit.gates, spec.guards);
        self.unit.gates.push(DecisionGate {
            id: id.clone(),
            kind: spec.kind.to_string(),
            purpose: spec.purpose.to_string(),
            condition: expr,
            location: cond_loc,
            statement: spec.statement_loc,
            parents,
            region: spec.region_state.region.clone(),
            lexical_region_id: Some(spec.region_state.lexical_region_id.clone()),
        });
        Some(id)
    }

    pub(super) fn emit_operation(&mut self, session: &mut TsSession<'_>, spec: OperationSpec<'_>) {
        if self.unit.operations.len() >= MAX_DECISION_OPERATIONS {
            self.limits.add(OPERATION_LIMIT_MESSAGE);
            return;
        }
        let mut callbacks: Vec<OperationCallback> = Vec::new();
        deferred_callbacks(session, spec.node, spec.node, &mut callbacks);
        let target_id = spec.expr.and_then(|expression| {
            let value = unwrap_expr(session, expression);
            if matches!(
                session.read().node_kind(value),
                SyntaxKind::CallExpression | SyntaxKind::NewExpression
            ) {
                resolve_call(
                    session,
                    self.call_sites,
                    self.decl_index,
                    self.definitions,
                    self.functions,
                    value,
                )
            } else {
                None
            }
        });
        let written_symbol_id = written_declaration_id(session, spec.node, self.definitions);
        let source_text = session.read().node_text(spec.node);
        let display_text = operation_display_text(session, spec.node, &source_text);
        let has_callbacks = !callbacks.is_empty();
        let id = format!("o{}", self.unit.operations.len());
        let location = Location::from(&session.node_span(spec.node));
        let refs = self.ctx.refs(session, spec.node);
        let retained = retained_guards(&self.unit.gates, spec.guards);
        self.unit.operations.push(DecisionOperation {
            id,
            kind: spec.kind.to_string(),
            label: spec.label,
            text: source_text,
            display_text: Some(display_text),
            location,
            guards: retained,
            region: spec.region_state.region.clone(),
            lexical_region_id: Some(spec.region_state.lexical_region_id.clone()),
            refs,
            target_id,
            written_symbol_id,
            callbacks,
            terminal: spec.terminal,
        });
        if has_callbacks {
            self.limits.add(
                "Callback bodies are deferred/unmodeled, not immediate operations of this function.",
            );
        }
    }

    pub(super) fn add_observed_inputs(&mut self) {
        let mut reads = Vec::new();
        for gate in &self.unit.gates {
            reads.extend(gate.condition.refs.iter().cloned());
        }
        for operation in &self.unit.operations {
            reads.extend(operation.refs.iter().cloned());
        }
        for key in unique_sorted(reads) {
            if !self.unit.inputs.iter().any(|input| input.key == key)
                && let Some((index, rest)) = key.split_once('.')
                && let Some(root) = self
                    .unit
                    .inputs
                    .iter()
                    .find(|input| input.key == index)
                    .cloned()
            {
                let path: Vec<String> = rest.split('.').map(ToString::to_string).collect();
                let mut display = root.name;
                for segment in &path {
                    display.push('.');
                    display.push_str(segment);
                }
                self.unit.inputs.push(DecisionInput {
                    origin: "observed-property".to_string(),
                    key,
                    name: display,
                    position: root.position,
                    path,
                    type_text: "(property read; declaration not expanded)".to_string(),
                    optional: false,
                    rest: root.rest,
                    default_value: None,
                    location: root.location,
                });
            }
        }
    }

    pub(super) fn finish(mut self) -> FlowFunction {
        self.unit.limits = self.limits.into_vec();
        self.unit
    }
}

impl DecisionSink for FunctionEmitter<'_> {
    fn gate_count(&self) -> usize {
        FunctionEmitter::gate_count(self)
    }

    fn gate_id(&self, index: usize) -> Option<String> {
        FunctionEmitter::gate_id(self, index)
    }

    fn can_emit_statement(&mut self) -> bool {
        FunctionEmitter::can_emit_statement(self)
    }

    fn record_limit(&mut self, message: &str) {
        FunctionEmitter::record_limit(self, message)
    }

    fn next_try_regions(
        &mut self,
        parent: &DecisionRegion,
    ) -> (DecisionRegion, DecisionRegion, DecisionRegion) {
        FunctionEmitter::next_try_regions(self, parent)
    }

    fn emit_gate(&mut self, session: &mut TsSession<'_>, spec: GateSpec<'_>) -> Option<String> {
        FunctionEmitter::emit_gate(self, session, spec)
    }

    fn emit_operation(&mut self, session: &mut TsSession<'_>, spec: OperationSpec<'_>) {
        FunctionEmitter::emit_operation(self, session, spec)
    }
}
