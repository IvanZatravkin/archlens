use archlens_core::model::{DecisionGate, GuardRef, Location};
use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};
use rustc_hash::FxHashSet;

use super::syntax::if_statement_parts;

const ROOT_LEXICAL_REGION_ID: &str = "";

pub(super) struct DecisionRegion {
    pub(super) region: Vec<String>,
    pub(super) lexical_region_id: String,
}

pub(super) struct GateSpec<'a> {
    pub(super) kind: &'a str,
    pub(super) condition: NodeId,
    pub(super) guards: &'a [GuardRef],
    pub(super) region_state: &'a DecisionRegion,
    pub(super) purpose: &'a str,
    pub(super) op: Option<&'a str>,
    pub(super) statement_loc: Option<Location>,
}

pub(super) struct OperationSpec<'a> {
    pub(super) node: NodeId,
    pub(super) kind: &'a str,
    pub(super) label: String,
    pub(super) guards: &'a [GuardRef],
    pub(super) region_state: &'a DecisionRegion,
    pub(super) expr: Option<NodeId>,
    pub(super) terminal: Option<String>,
}

pub(super) trait DecisionSink {
    fn gate_count(&self) -> usize;
    fn gate_id(&self, index: usize) -> Option<String>;
    fn can_emit_statement(&mut self) -> bool;
    fn record_limit(&mut self, message: &str);
    fn next_try_regions(
        &mut self,
        parent: &DecisionRegion,
    ) -> (DecisionRegion, DecisionRegion, DecisionRegion);
    fn emit_gate(&mut self, session: &mut TsSession<'_>, spec: GateSpec<'_>) -> Option<String>;
    fn emit_operation(&mut self, session: &mut TsSession<'_>, spec: OperationSpec<'_>);
}

impl DecisionRegion {
    pub(super) fn root() -> Self {
        Self {
            region: Vec::new(),
            lexical_region_id: ROOT_LEXICAL_REGION_ID.to_string(),
        }
    }
}

pub(super) struct TryRegionFactory {
    next_index: usize,
}

impl TryRegionFactory {
    pub(super) fn new() -> Self {
        Self { next_index: 0 }
    }

    pub(super) fn next(
        &mut self,
        parent: &DecisionRegion,
    ) -> (DecisionRegion, DecisionRegion, DecisionRegion) {
        let index = self.next_index;
        self.next_index += 1;
        let prefix = if !parent.lexical_region_id.is_empty()
            && parent.lexical_region_id != ROOT_LEXICAL_REGION_ID
        {
            format!("{}/", parent.lexical_region_id)
        } else {
            String::new()
        };
        let make = |label: &str| {
            let mut region = parent.region.clone();
            region.push(label.to_string());
            DecisionRegion {
                region,
                lexical_region_id: format!("{prefix}{label}:{index}"),
            }
        };
        (make("try"), make("catch"), make("finally"))
    }
}

pub(super) struct OrderedLimitSet {
    items: Vec<String>,
    seen: FxHashSet<String>,
}

impl OrderedLimitSet {
    pub(super) fn new() -> Self {
        Self {
            items: Vec::new(),
            seen: FxHashSet::default(),
        }
    }

    pub(super) fn add(&mut self, msg: &str) {
        if self.seen.insert(msg.to_string()) {
            self.items.push(msg.to_string());
        }
    }

    pub(super) fn into_vec(self) -> Vec<String> {
        self.items
    }
}

pub(super) fn statement_exits(session: &mut TsSession<'_>, stmt: NodeId) -> bool {
    match session.read().node_kind(stmt) {
        SyntaxKind::ReturnStatement | SyntaxKind::ThrowStatement => true,
        SyntaxKind::Block => {
            let children = session.ast().node_children(stmt);
            children
                .into_iter()
                .any(|inner| statement_exits(session, inner))
        }
        SyntaxKind::IfStatement => {
            if let Some((_, then_stmt, Some(else_stmt))) = if_statement_parts(session, stmt) {
                statement_exits(session, then_stmt) && statement_exits(session, else_stmt)
            } else {
                false
            }
        }
        _ => false,
    }
}

fn branch_guard(gate_id: &str, arm: &str) -> GuardRef {
    GuardRef {
        id: gate_id.to_string(),
        arm: arm.to_string(),
        origin: Some("branch".to_string()),
    }
}

pub(super) fn branch_path(parents: &[GuardRef], gate_id: &str, arm: &str) -> Vec<GuardRef> {
    let mut out = parents.to_vec();
    out.push(branch_guard(gate_id, arm));
    out
}

pub(super) fn continuation_after_if(
    gate_id: Option<&str>,
    then_exits: bool,
    else_exits: bool,
    parents: &[GuardRef],
) -> Option<Vec<GuardRef>> {
    let gate_id = gate_id?;
    if then_exits == else_exits {
        return None;
    }
    let continuing_arm = if then_exits { "false" } else { "true" };
    let mut out = parents.to_vec();
    out.push(GuardRef {
        id: gate_id.to_string(),
        arm: continuing_arm.to_string(),
        origin: Some("continuation".to_string()),
    });
    Some(out)
}

pub(super) fn retained_guards(gates: &[DecisionGate], guards: &[GuardRef]) -> Vec<GuardRef> {
    let known: FxHashSet<&str> = gates.iter().map(|g| g.id.as_str()).collect();
    guards
        .iter()
        .filter(|g| known.contains(g.id.as_str()))
        .cloned()
        .collect()
}

pub(super) fn terminal_kind(returned: bool, thrown: bool) -> Option<String> {
    if returned {
        Some("return".to_string())
    } else if thrown {
        Some("throw".to_string())
    } else {
        None
    }
}
