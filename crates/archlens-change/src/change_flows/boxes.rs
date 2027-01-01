use indexmap::IndexMap;

use crate::anchors::{AnchorSite, resolve_anchor_target};
use crate::decision_evaluate::{DecisionValue, bind_call};
use archlens_core::js::json_stringify;
use archlens_core::model::{
    AuthoredBoxSpec, CallBinding, ExecutionBinding, FlowBindingSummary, FlowBoxMark, FlowFunction,
    FlowSide, FlowSymbol, ReviewViewsData,
};

use super::anchors::{Nodes, execution_of, present};

fn summary(parameter: &str, argument: String, value: Option<DecisionValue>) -> FlowBindingSummary {
    let (value, unavailable_reason) = match value {
        None => (None, Some("Argument not passed at call site.".to_owned())),
        Some(DecisionValue::Unknown { reason }) => (None, Some(reason)),
        Some(DecisionValue::Scalar(value)) => (Some(json_stringify(&value)), None),
        Some(DecisionValue::Undefined) => (Some("undefined".to_owned()), None),
        Some(DecisionValue::Object { .. }) => (Some("object".to_owned()), None),
    };
    FlowBindingSummary {
        parameter: parameter.to_owned(),
        argument,
        value,
        unavailable_reason,
    }
}

/// The parameters of a hop, or why none can be shown.
pub(super) type Bound = Result<Vec<FlowBindingSummary>, &'static str>;

fn execution_only_bindings(
    bindings: &[&ExecutionBinding],
    reason: &str,
) -> Vec<FlowBindingSummary> {
    bindings
        .iter()
        .map(|b| {
            let known = !b.value_kinds.is_empty();
            FlowBindingSummary {
                parameter: b.parameter.clone(),
                argument: present(Some(&b.argument)).unwrap_or_else(|| b.parameter.clone()),
                value: known.then(|| b.value_kinds.join(" | ")),
                unavailable_reason: (!known).then(|| reason.to_owned()),
            }
        })
        .collect()
}

pub(super) fn bind_flow_arrow(
    function: Option<&FlowFunction>,
    call: Option<&CallBinding>,
    executed: &[&ExecutionBinding],
) -> Bound {
    let Some(call) = call else {
        if executed.is_empty() {
            return Err("No CallBinding captured for this call site.");
        }
        let reason = "Execution binding recorded without concrete value kind.";
        return Ok(execution_only_bindings(executed, reason));
    };
    let parameters = |f: &FlowFunction| {
        f.inputs
            .iter()
            .any(|p| p.origin == "parameter" && p.path.len() <= 1)
    };
    let Some(function) = function.filter(|f| parameters(f)) else {
        if !executed.is_empty() {
            return Ok(execution_only_bindings(
                executed,
                "Unbound in execution IR.",
            ));
        }
        return Err(if function.is_some() {
            "Callee declares no modeled parameter inputs."
        } else {
            "Callee parameters are not in captured Decision IR."
        });
    };
    let by_parameter: IndexMap<&str, &ExecutionBinding> = executed
        .iter()
        .map(|&b| (b.parameter.as_str(), b))
        .collect();
    let evaluated = bind_call(function, call);
    Ok(function
        .inputs
        .iter()
        .filter(|p| p.origin == "parameter" && p.path.len() <= 1)
        .map(|p| {
            let exec = by_parameter.get(p.name.as_str());
            let spread = p.rest || call.spread_from.is_some_and(|from| p.position >= from);
            let position = p.position as usize;
            let argument = call
                .args
                .get(position)
                .map(|arg| arg.text.clone())
                .or_else(|| exec.map(|b| b.argument.clone()))
                .unwrap_or_else(|| if spread { "...spread" } else { "(omitted)" }.to_owned());
            let value = evaluated.get(position).cloned().flatten();
            let found = summary(&p.name, argument, value);
            match exec {
                // What execution saw stands in for a value the expressions do not give.
                Some(exec)
                    if present(found.unavailable_reason.as_deref()).is_some()
                        && !exec.value_kinds.is_empty() =>
                {
                    FlowBindingSummary {
                        argument: present(Some(&exec.argument)).unwrap_or(found.argument),
                        value: Some(exec.value_kinds.join(" | ")),
                        unavailable_reason: None,
                        ..found
                    }
                }
                _ => found,
            }
        })
        .collect())
}

pub(super) fn resolve_box(
    data: &ReviewViewsData,
    nodes_by_id: &Nodes,
    side: FlowSide,
    spec: &AuthoredBoxSpec,
) -> FlowBoxMark {
    let t = resolve_anchor_target(
        data,
        nodes_by_id,
        side,
        &AnchorSite {
            symbol: spec.symbol.as_deref(),
            file: spec.file.as_deref(),
            line: spec.line,
            end_line: spec.end_line,
            label: &spec.title,
        },
    );
    let executed = execution_of(data, side).is_some_and(|snapshot| {
        !snapshot.contexts.is_empty()
            && t.node.is_some_and(|n| {
                let id = Some(n.node.id.as_str());
                snapshot
                    .procedures
                    .iter()
                    .any(|p| p.symbol_id.as_deref() == id || Some(p.id.as_str()) == id)
            })
    });
    let asked = spec.origin.as_deref().filter(|o| !o.is_empty());
    let origin = if !t.is_symbol {
        "source-text"
    } else if executed && asked.is_none_or(|o| o == "execution-ir") {
        "execution-ir"
    } else if data.decisions.is_some() {
        // A symbol is never a file, so any captured decisions cover it.
        "decision-ir"
    } else {
        "source-text"
    };
    let certainty = if t.is_symbol && origin != "source-text" {
        "resolved"
    } else {
        "inferred"
    };
    let declared = t.node.zip(t.source_node).filter(|_| t.is_symbol);
    let resolved = t.unresolved_reason.is_none();
    FlowBoxMark {
        kind: "box".to_owned(),
        id: spec.id.clone(),
        title: spec.title.clone(),
        subtitle: present(spec.subtitle.as_deref()),
        variant: present(spec.variant.as_deref()),
        node_id: declared.map(|(n, _)| n.node.id.clone()),
        symbol: declared.map(|(n, s)| FlowSymbol {
            name: s.qualified_name.clone(),
            kind: n.node.kind.clone(),
            signature: present(Some(&s.signature)),
        }),
        source_line: t.source_line,
        location: t.location.filter(|_| resolved),
        unresolved_reason: t.unresolved_reason,
        origin: origin.to_owned(),
        certainty: certainty.to_owned(),
        inspect: t.inspect,
    }
}
