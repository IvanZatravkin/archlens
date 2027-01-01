use indexmap::IndexMap;

use crate::anchors::{AnchorSite, parse_anchor_string, resolve_anchor_target};
use archlens_core::model::{
    AuthoredAnchor, ExecutionSnapshot, FlowAnchor, FlowSide, FlowSnapshot, NodeDelta,
    ReviewViewsData,
};

pub(super) type Nodes<'a> = IndexMap<&'a str, &'a NodeDelta>;

/// A field TypeScript writes only when it is truthy.
pub(super) fn present(text: Option<&str>) -> Option<String> {
    text.filter(|text| !text.is_empty()).map(str::to_owned)
}

pub(super) fn execution_of(data: &ReviewViewsData, side: FlowSide) -> Option<&ExecutionSnapshot> {
    data.execution.as_ref().map(|e| match side {
        FlowSide::Base => &e.base,
        FlowSide::Head => &e.head,
    })
}

pub(super) fn decisions_of(data: &ReviewViewsData, side: FlowSide) -> Option<&FlowSnapshot> {
    data.decisions.as_ref().map(|d| match side {
        FlowSide::Base => &d.base,
        FlowSide::Head => &d.head,
    })
}

/// Neither side has an execution context, so the reader has to be asked for an entry.
pub(super) fn execution_entry_required(data: &ReviewViewsData) -> bool {
    [FlowSide::Base, FlowSide::Head]
        .into_iter()
        .all(|side| execution_of(data, side).is_none_or(|snapshot| snapshot.contexts.is_empty()))
}

pub(super) fn resolve_anchor(
    data: &ReviewViewsData,
    nodes_by_id: &Nodes,
    side: FlowSide,
    input: &AuthoredAnchor,
) -> FlowAnchor {
    let parsed;
    let spec = match input {
        AuthoredAnchor::Spec(spec) => spec,
        AuthoredAnchor::Text(raw) => {
            let sources = match side {
                FlowSide::Base => &data.review.sources.base,
                FlowSide::Head => &data.review.sources.head,
            };
            parsed = parse_anchor_string(raw, |path| sources.contains_key(path));
            &parsed
        }
    };
    let target = spec.symbol.clone().unwrap_or_else(|| {
        match spec.file.as_deref().filter(|file| !file.is_empty()) {
            Some(file) => match spec.line {
                Some(line) if line != 0 => format!("{file}:{line}"),
                _ => file.to_owned(),
            },
            None => "anchor".to_owned(),
        }
    });
    let label = spec.label.clone().unwrap_or_else(|| target.clone());
    let found = resolve_anchor_target(
        data,
        nodes_by_id,
        side,
        &AnchorSite {
            symbol: spec.symbol.as_deref(),
            file: spec.file.as_deref(),
            line: spec.line,
            end_line: spec.end_line,
            label: &label,
        },
    );
    let resolved = found.unresolved_reason.is_none();
    FlowAnchor {
        label,
        target,
        side,
        resolved,
        location: found.location.filter(|_| resolved),
        node_id: found.node.filter(|_| resolved).map(|n| n.node.id.clone()),
        unresolved_reason: found.unresolved_reason,
        inspect: found.inspect,
    }
}
