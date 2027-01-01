use crate::records::{FlowSide, InputRevisionStatus, string_union};
use serde::{Deserialize, Serialize};

pub type Outcomes = ReportOutcomes;

string_union!(OutcomeSource { TestResults = "test-results", Gates = "gates" });
string_union!(OutcomeSideState { Pass = "pass", Fail = "fail", NotMeasured = "not-measured" });
string_union!(OutcomeChangeKind {
    Unchanged = "unchanged",
    Improved = "improved",
    Regressed = "regressed",
    NotMeasured = "not-measured",
});

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportOutcomeCell {
    pub state: OutcomeSideState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    pub revision_status: InputRevisionStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision_detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missing_reason: Option<String>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ReportOutcomeRow {
    pub id: String,
    pub kind: OutcomeSource,
    pub label: String,
    pub before: ReportOutcomeCell,
    pub after: ReportOutcomeCell,
    pub change: OutcomeChangeKind,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportOutcomeMissingInput {
    pub side: FlowSide,
    pub kind: OutcomeSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    pub revision_status: InputRevisionStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision_detail: Option<String>,
    pub reason: String,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportOutcomes {
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
    pub rows: Vec<ReportOutcomeRow>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub missing_inputs: Vec<ReportOutcomeMissingInput>,
}

pub(in crate::sections) use crate::sections::empty_art as attach_art;
