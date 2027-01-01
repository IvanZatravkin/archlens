use std::cell::OnceCell;

use indexmap::IndexMap;

use crate::anchors::{
    build_inspect_target, dec_inspect, resolve_location, to_core_loc, to_flow_loc,
};
use crate::execution_queries::{RuntimeDelta, runtime_deltas};
use archlens_core::js::js_trim;
use archlens_core::model::{
    AuthoredArrowSpec, FlowArrowMark, FlowBoxMark, FlowInspectTarget, FlowLocation, FlowSide,
    ReviewViewsData,
};

use super::anchors::{Nodes, decisions_of, execution_of, present};
use super::boxes::{Bound, bind_flow_arrow};
use super::observations::boundary;
use super::search::ArrowSearch;

struct ArrowWork<'a> {
    caller_text: Option<String>,
    to_location: Option<FlowLocation>,
    search: ArrowSearch<'a>,
    message: Option<&'a archlens_core::model::MessageLink>,
    event: Option<&'a archlens_core::model::RuntimeEvent>,
    executed: Vec<&'a archlens_core::model::ExecutionBinding>,
    call: Option<&'a archlens_core::model::CallBinding>,
    operation: Option<(&'a str, &'a archlens_core::model::DecisionOperation)>,
    edge: Option<(
        &'a archlens_core::model::EdgeDelta,
        Option<&'a archlens_core::model::Location>,
        usize,
    )>,
}

struct MatchedDetails {
    flow_location: Option<FlowLocation>,
    code_text: Option<String>,
    origin: String,
    certainty: String,
    bound: Bound,
}

fn initial_arrow(
    spec: &AuthoredArrowSpec,
    caller_location: Option<FlowLocation>,
    errors: Vec<String>,
) -> FlowArrowMark {
    FlowArrowMark {
        kind: "arrow".to_owned(),
        id: spec.id.clone(),
        from_mark_id: spec.from_mark_id.clone(),
        to_mark_id: spec.to_mark_id.clone(),
        caption: present(spec.caption.as_deref()),
        evidence: None,
        code_text: None,
        caller_location,
        callee_location: None,
        bindings: Some(Vec::new()),
        binding_unavailable_reason: None,
        bidirectional: spec.bidirectional.filter(|&b| b),
        unresolved_reason: (!errors.is_empty()).then(|| errors.join("; ")),
        origin: None,
        certainty: None,
        inspect: None,
    }
}

fn unmatched_arrow(mut arrow: FlowArrowMark, work: ArrowWork<'_>) -> FlowArrowMark {
    // An authored line with code on it is shown as written, though nothing captured is there.
    if work.search.spec.line.is_some()
        && let Some(text) = work.caller_text
    {
        arrow.code_text = Some(text);
        arrow.origin = Some("source-text".to_owned());
        arrow.certainty = Some("inferred".to_owned());
        arrow.callee_location = work.to_location;
    }
    let site = work.search.site.as_ref();
    arrow.inspect = build_inspect_target(
        work.search.data,
        work.search.nodes_by_id,
        work.search.side,
        site,
        work.search.spec.caption.as_deref(),
    );
    arrow
}

fn matched_details(work: &ArrowWork<'_>) -> MatchedDetails {
    let matched_location = work
        .call
        .map(|c| c.location.clone())
        .or_else(|| work.operation.map(|(_, o)| o.location.clone()))
        .or_else(|| work.event.map(|e| e.location.clone()))
        .or_else(|| work.edge.and_then(|(_, location, _)| location.cloned()))
        .or_else(|| work.search.site.as_ref().map(to_core_loc));
    let flow_location = matched_location.map(|l| to_flow_loc(work.search.side, &l));
    let location_text = flow_location.as_ref().and_then(|l| {
        let found = resolve_location(
            work.search.data,
            work.search.side,
            &l.file,
            Some(l.line),
            l.end_line,
        );
        found.ok().map(|found| found.text)
    });
    let code_text = [
        work.call.map(|c| c.text.as_str()),
        work.operation.map(|(_, o)| o.text.as_str()),
        work.event.map(|e| e.text.as_str()),
    ]
    .into_iter()
    .flatten()
    .map(js_trim)
    .find(|text| !text.is_empty())
    .map(str::to_owned)
    .or(location_text.filter(|text| !text.is_empty()));

    let origin = if work.message.is_some() || work.event.is_some() {
        "execution-ir"
    } else {
        let otherwise = if work.call.is_some() && !work.executed.is_empty() {
            "execution-ir"
        } else {
            "decision-ir"
        };
        work.search.spec.origin.as_deref().unwrap_or(otherwise)
    };
    let asked = work.search.spec.certainty.as_deref();
    let certainty = if work.message.is_some() {
        "possible"
    } else if work.event.is_some() {
        asked.unwrap_or(if work.call.is_some() {
            "resolved"
        } else {
            "possible"
        })
    } else if work.call.is_some() {
        asked.unwrap_or("resolved")
    } else if let Some((_, operation)) = work.operation {
        let loose =
            boundary(&operation.text) && operation.target_id.as_ref().is_none_or(String::is_empty);
        asked.unwrap_or(if loose { "inferred" } else { "resolved" })
    } else {
        let syntax = work
            .edge
            .is_some_and(|(edge, ..)| edge.edge.certainty == "syntax");
        asked.unwrap_or(if syntax { "inferred" } else { "resolved" })
    };

    let callee_id = work
        .call
        .map(|c| c.target_id.as_str())
        .filter(|id| !id.is_empty())
        .or(work.search.to_node_id);
    let callee = callee_id.and_then(|id| {
        decisions_of(work.search.data, work.search.side)?
            .functions
            .get(id)
    });
    let bound = if work.call.is_some() || !work.executed.is_empty() {
        bind_flow_arrow(callee, work.call, &work.executed)
    } else {
        Err("No CallBinding captured at this hop (message/operation edge).")
    };

    MatchedDetails {
        flow_location,
        code_text,
        origin: origin.to_owned(),
        certainty: certainty.to_owned(),
        bound,
    }
}

fn matched_arrow<'d>(
    mut arrow: FlowArrowMark,
    data: &'d ReviewViewsData,
    deltas: &OnceCell<Vec<RuntimeDelta<'d>>>,
    work: ArrowWork<'_>,
) -> FlowArrowMark {
    let details = matched_details(&work);
    let delta = data.execution.as_ref().and_then(|execution| {
        deltas
            .get_or_init(|| runtime_deltas(execution))
            .iter()
            .find(|d| {
                let (link, sent) = match work.search.side {
                    FlowSide::Base => (d.before_link, d.before),
                    FlowSide::Head => (d.after_link, d.after),
                };
                work.message
                    .is_some_and(|m| link.is_some_and(|l| l.id == m.id))
                    || work
                        .event
                        .is_some_and(|e| sent.is_some_and(|s| s.id == e.id))
            })
    });
    let caption = work.search.spec.caption.as_deref();
    let inspect = if let Some(delta) = delta {
        Some(FlowInspectTarget::ExecutionRoute {
            id: delta.id.clone(),
        })
    } else if let Some(call) = work.call {
        let label = caption.unwrap_or(&call.text);
        Some(dec_inspect(
            work.search.side,
            &call.owner_id,
            label,
            &call.location,
        ))
    } else if let Some((owner, operation)) = work.operation {
        let label = caption.unwrap_or(&operation.kind);
        Some(dec_inspect(
            work.search.side,
            owner,
            label,
            &operation.location,
        ))
    } else if let Some((edge, _, site)) = work.edge {
        Some(FlowInspectTarget::Edge {
            id: edge.edge.id.clone(),
            revision: work.search.side,
            site: site as u64,
        })
    } else {
        let at = details.flow_location.as_ref().or(work.search.site.as_ref());
        build_inspect_target(data, work.search.nodes_by_id, work.search.side, at, caption)
    };

    arrow.evidence = [
        work.call.map(|call| &call.id),
        work.message.map(|message| &message.id),
        work.event.map(|event| &event.id),
        work.operation.map(|(_, operation)| &operation.id),
        work.edge.map(|(edge, ..)| &edge.edge.id),
    ]
    .into_iter()
    .flatten()
    .next()
    .filter(|id| !id.is_empty())
    .cloned();
    arrow.code_text = details.code_text;
    arrow.origin = Some(details.origin);
    arrow.certainty = Some(details.certainty);
    match details.bound {
        Ok(bindings) => arrow.bindings = Some(bindings),
        Err(reason) => arrow.binding_unavailable_reason = Some(reason.to_owned()),
    }
    arrow.caller_location = arrow.caller_location.or(details.flow_location);
    arrow.callee_location = work.to_location;
    arrow.inspect = inspect;
    arrow
}

pub(super) fn resolve_arrow<'d>(
    data: &'d ReviewViewsData,
    nodes_by_id: &Nodes,
    side: FlowSide,
    spec: &AuthoredArrowSpec,
    boxes_by_id: &IndexMap<&str, &FlowBoxMark>,
    deltas: &OnceCell<Vec<RuntimeDelta<'d>>>,
) -> FlowArrowMark {
    let from = boxes_by_id.get(spec.from_mark_id.as_str());
    let to = boxes_by_id.get(spec.to_mark_id.as_str());
    let mut errors = Vec::new();
    if from.is_none() {
        errors.push(format!("Unknown fromMarkId \"{}\"", spec.from_mark_id));
    }
    if to.is_none() {
        errors.push(format!("Unknown toMarkId \"{}\"", spec.to_mark_id));
    }

    let mut caller_location = None;
    let mut caller_text = None;
    let mut anchor_failed = false;
    if let Some(file) = &spec.file {
        match resolve_location(data, side, file, spec.line, spec.end_line) {
            Ok(found) => {
                caller_text = Some(found.text).filter(|text| !text.is_empty());
                caller_location = Some(FlowLocation {
                    side,
                    file: found.file,
                    line: found.line,
                    end_line: found.end_line,
                });
            }
            Err(reason) => {
                anchor_failed = true;
                errors.push(reason);
            }
        }
    } else {
        caller_location = from.and_then(|mark| mark.location.clone());
    }

    let search = ArrowSearch {
        data,
        nodes_by_id,
        side,
        spec,
        to_node_id: to
            .and_then(|mark| mark.node_id.as_deref())
            .filter(|id| !id.is_empty()),
        callee_name: spec
            .callee
            .as_deref()
            .map(js_trim)
            .filter(|name| !name.is_empty()),
        site: caller_location.clone(),
    };
    let to_location = to.and_then(|mark| mark.location.clone());
    let to_file = to_location.as_ref().map(|location| location.file.as_str());

    let snapshot = execution_of(data, side).filter(|snapshot| !snapshot.contexts.is_empty());
    let (message, event, executed) = match snapshot {
        Some(snapshot) if !anchor_failed => search.execution(snapshot, to_file),
        _ => (None, None, Vec::new()),
    };
    let decisions = decisions_of(data, side).filter(|_| !anchor_failed);
    let call = decisions.and_then(|snapshot| search.call(snapshot));
    let operation = decisions
        .filter(|_| call.is_none())
        .and_then(|snapshot| search.operation(snapshot));
    let matched = message.is_some() || event.is_some() || call.is_some() || operation.is_some();
    let edge = if matched || anchor_failed {
        None
    } else {
        search.edge()
    };

    let work = ArrowWork {
        caller_text,
        to_location,
        search,
        message,
        event,
        executed,
        call,
        operation,
        edge,
    };
    let arrow = initial_arrow(spec, caller_location, errors);
    if !matched && work.edge.is_none() {
        return unmatched_arrow(arrow, work);
    }
    matched_arrow(arrow, data, deltas, work)
}
