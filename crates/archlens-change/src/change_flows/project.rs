use std::cell::OnceCell;

use indexmap::IndexSet;

use archlens_core::model::{
    AnalysisMeta, ChangeFlowsModel, FlowModel, FlowSide, FlowsActual, FlowsExpected,
    RejectedFlowsNotice, ReviewViewsData,
};

use super::AuthoredFlows;
use super::anchors::{Nodes, execution_entry_required, present};
use super::lanes::project_lane;
use super::observations::project_observations;

/// `route_node_ids` are the declarations already shown on a route.
pub fn project_change_flows(
    data: &ReviewViewsData,
    authored: Option<AuthoredFlows>,
    route_node_ids: &IndexSet<String>,
) -> ChangeFlowsModel {
    let nodes_by_id: Nodes = data
        .review
        .nodes
        .iter()
        .map(|n| (n.node.id.as_str(), n))
        .collect();
    let mut model = ChangeFlowsModel {
        schema_version: 1,
        usable: false,
        execution_entry_required: execution_entry_required(data),
        source_path: None,
        title: None,
        summary: None,
        rejected: None,
        flows: Vec::new(),
        observations: project_observations(data, &nodes_by_id, route_node_ids),
    };
    let revision = |meta: &AnalysisMeta| {
        present(meta.revision.as_deref()).unwrap_or_else(|| "directory".to_owned())
    };
    let expected = FlowsExpected {
        base_revision: revision(&data.review.base),
        head_revision: revision(&data.review.head),
        fingerprint: data.review.fingerprint.clone(),
    };
    let rejected = |path: &str, reason: String, expected, actual| RejectedFlowsNotice {
        status: "rejected-flows".to_owned(),
        path: path.to_owned(),
        reason,
        expected,
        actual,
    };
    let authored = match authored {
        None => return model,
        Some(AuthoredFlows::Refused { path, error }) => {
            let actual = FlowsActual {
                base_revision: None,
                head_revision: None,
                fingerprint: None,
            };
            model.source_path = Some(path.to_owned());
            model.rejected = Some(rejected(path, error.to_owned(), expected, actual));
            return model;
        }
        Some(AuthoredFlows::Parsed(document)) => document,
    };

    let errors: Vec<String> = [
        (
            "baseRevision",
            &expected.base_revision,
            &authored.base_revision,
        ),
        (
            "headRevision",
            &expected.head_revision,
            &authored.head_revision,
        ),
        ("fingerprint", &expected.fingerprint, &authored.fingerprint),
    ]
    .into_iter()
    .filter(|(_, wanted, got)| wanted != got)
    .map(|(field, wanted, got)| format!("{field} mismatch: expected {wanted}, got {got}"))
    .collect();
    if !errors.is_empty() {
        let actual = FlowsActual {
            base_revision: Some(authored.base_revision.clone()),
            head_revision: Some(authored.head_revision.clone()),
            fingerprint: Some(authored.fingerprint.clone()),
        };
        model.source_path = authored.source_path.clone();
        let path = authored.source_path.as_deref().unwrap_or("--flows");
        model.rejected = Some(rejected(path, errors.join("; "), expected, actual));
        return model;
    }

    let deltas = OnceCell::new();
    model.flows = authored
        .flows
        .iter()
        .map(|spec| FlowModel {
            id: spec.id.clone(),
            title: spec.title.clone(),
            question: present(spec.question.as_deref()),
            concern: present(spec.concern.as_deref()),
            origin: "authored".to_owned(),
            before: project_lane(data, &nodes_by_id, FlowSide::Base, &spec.before, &deltas),
            after: project_lane(data, &nodes_by_id, FlowSide::Head, &spec.after, &deltas),
        })
        .collect();
    model.usable = !model.flows.is_empty();
    model.source_path = present(authored.source_path.as_deref());
    model.title = present(authored.title.as_deref());
    model.summary = present(authored.summary.as_deref());
    model
}
