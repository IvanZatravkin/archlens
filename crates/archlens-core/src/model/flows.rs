//! The authored change flows and bounded observations of `src/review/model.ts`.

use serde::{Deserialize, Serialize};

use super::FlowSide;
use crate::review_data::Location;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum FlowInspectTarget {
    ChangeNode {
        id: String,
    },
    Symbol {
        id: String,
    },
    DecisionEvidence {
        id: String,
        label: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        before: Option<Location>,
        #[serde(skip_serializing_if = "Option::is_none")]
        after: Option<Location>,
    },
    Edge {
        id: String,
        revision: FlowSide,
        site: u64,
    },
    ExecutionRoute {
        id: String,
    },
    File {
        path: String,
    },
}

/// An anchor given as a bare string or spelled out.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum AuthoredAnchor {
    Text(String),
    Spec(AuthoredAnchorSpec),
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowLocation {
    pub side: FlowSide,
    pub file: String,
    pub line: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowBindingSummary {
    pub parameter: String,
    pub argument: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowAnchor {
    pub label: String,
    pub target: String,
    pub side: FlowSide,
    pub resolved: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<FlowLocation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unresolved_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inspect: Option<FlowInspectTarget>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowSymbol {
    pub name: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
}

/// A box mark; `kind` is `box`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowBoxMark {
    pub kind: String,
    pub id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbol: Option<FlowSymbol>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_line: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<FlowLocation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unresolved_reason: Option<String>,
    pub origin: String,
    pub certainty: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inspect: Option<FlowInspectTarget>,
}

/// An arrow mark; `kind` is `arrow`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowArrowMark {
    pub kind: String,
    pub id: String,
    pub from_mark_id: String,
    pub to_mark_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evidence: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caller_location: Option<FlowLocation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub callee_location: Option<FlowLocation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bindings: Option<Vec<FlowBindingSummary>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binding_unavailable_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bidirectional: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unresolved_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub certainty: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inspect: Option<FlowInspectTarget>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowLaneModel {
    pub side: FlowSide,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub narrative: Option<String>,
    pub narrative_origin: String,
    pub witness_links: Vec<FlowAnchor>,
    pub anchors: Vec<FlowAnchor>,
    pub boxes: Vec<FlowBoxMark>,
    pub arrows: Vec<FlowArrowMark>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowModel {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub concern: Option<String>,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub question: Option<String>,
    pub origin: String,
    pub before: FlowLaneModel,
    pub after: FlowLaneModel,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowsExpected {
    pub base_revision: String,
    pub head_revision: String,
    pub fingerprint: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowsActual {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RejectedFlowsNotice {
    pub status: String,
    pub path: String,
    pub reason: String,
    pub expected: FlowsExpected,
    pub actual: FlowsActual,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservationCallItem {
    pub id: String,
    pub side: FlowSide,
    pub owner_name: String,
    pub kind: String,
    pub text: String,
    pub location: FlowLocation,
    pub origin: String,
    pub certainty: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binding_unavailable_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bindings: Option<Vec<FlowBindingSummary>>,
    pub inspect: FlowInspectTarget,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservationPropertyItem {
    pub id: String,
    pub side: FlowSide,
    pub owner_name: String,
    pub property_path: String,
    pub label: String,
    pub location: FlowLocation,
    pub inspect: FlowInspectTarget,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservationSignatureItem {
    pub id: String,
    pub name: String,
    pub file: String,
    pub status: String,
    pub signature_status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before_signature: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after_signature: Option<String>,
    pub location: FlowLocation,
    pub inspect: FlowInspectTarget,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservationArtifactItem {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_path: Option<String>,
    pub category: String,
    pub kind_label: String,
    pub status: String,
    pub inspect: FlowInspectTarget,
}

/// A bounded list with the count of everything it was cut from.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Observed<T> {
    pub total: u64,
    pub items: Vec<T>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeObservationsModel {
    pub execution_entry_required: bool,
    pub calls_and_ops: Observed<ObservationCallItem>,
    pub static_observations: Observed<ObservationPropertyItem>,
    pub collaborator_signatures: Observed<ObservationSignatureItem>,
    pub non_code_artifacts: Observed<ObservationArtifactItem>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeFlowsModel {
    pub schema_version: u32,
    pub usable: bool,
    pub execution_entry_required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rejected: Option<RejectedFlowsNotice>,
    pub flows: Vec<FlowModel>,
    pub observations: ChangeObservationsModel,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthoredAnchorSpec {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbol: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthoredBoxSpec {
    pub id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbol: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthoredArrowSpec {
    pub id: String,
    pub from_mark_id: String,
    pub to_mark_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub callee: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evidence: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub certainty: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bidirectional: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthoredFlowLaneSpec {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub narrative: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub witness_links: Option<Vec<AuthoredAnchor>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anchors: Option<Vec<AuthoredAnchor>>,
    pub boxes: Vec<AuthoredBoxSpec>,
    pub arrows: Vec<AuthoredArrowSpec>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthoredFlowSpec {
    pub id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub question: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub concern: Option<String>,
    pub before: AuthoredFlowLaneSpec,
    pub after: AuthoredFlowLaneSpec,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthoredFlowsDocument {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema_version: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    pub base_revision: String,
    pub head_revision: String,
    pub fingerprint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub flows: Vec<AuthoredFlowSpec>,
}
