mod decisions;
mod execution;
mod flows;
mod review;
mod rust_graph;

use archlens_types::Span;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use crate::js::deserialize_present;

pub use crate::review_data::Location;
pub use decisions::{
    CallBinding, DecisionExpression, DecisionGate, DecisionInput, DecisionOperation,
    ExtensionNormalised, FlowFunction, FlowSnapshot, GuardRef, OperationCallback,
};
pub use execution::{
    ExecutionBinding, ExecutionContext, ExecutionGap, ExecutionProcedure, ExecutionSnapshot,
    MessageLink, Reachability, RuntimeEvent,
};
pub use flows::{
    AuthoredAnchor, AuthoredAnchorSpec, AuthoredArrowSpec, AuthoredBoxSpec, AuthoredFlowLaneSpec,
    AuthoredFlowSpec, AuthoredFlowsDocument, ChangeFlowsModel, ChangeObservationsModel, FlowAnchor,
    FlowArrowMark, FlowBindingSummary, FlowBoxMark, FlowInspectTarget, FlowLaneModel, FlowLocation,
    FlowModel, FlowSymbol, FlowsActual, FlowsExpected, ObservationArtifactItem,
    ObservationCallItem, ObservationPropertyItem, ObservationSignatureItem, Observed,
    RejectedFlowsNotice,
};
pub use review::{
    AnalysisMeta, Artifact, DecisionData, Diagram, DiagramEdge, DiagramNode, EdgeChanges,
    EdgeDelta, ExecutionData, FileDelta, Finding, FrameCallShapeConfig, FrameConfig,
    MeasuredSideResult, NodeDelta, PatchEvidence, Point, Report, Review, ReviewPolicy,
    ReviewSources, ReviewSummary, ReviewUnknowns, ReviewViewsData, Sides, WgslComposeRule,
    WgslConfig, WgslPreambleSource, as_measured_list,
};
pub use rust_graph::{
    DependencyKind, RustAnchor, RustCrate, RustEdge, RustEdgeChange, RustGraphData, RustGraphSide,
    RustLimit, RustModule, RustModuleChange, RustModuleKind, RustUseChange, RustUseEdge,
    rust_edge_key, rust_use_key,
};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FlowSide {
    Base,
    #[default]
    Head,
}

impl FlowSide {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Base => "base",
            Self::Head => "head",
        }
    }
}

impl From<&Span> for Location {
    fn from(s: &Span) -> Self {
        Self {
            file: s.file.clone(),
            line: s.line,
            end_line: s.end_line,
            column: s.column,
            end_column: Some(s.end_column),
            start: Some(s.start),
            end: Some(s.end),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureEvidence {
    pub location: Location,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub declared_source: Option<String>,
    pub basis: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl From<&archlens_types::ts_types::SignatureEvidence> for SignatureEvidence {
    fn from(e: &archlens_types::ts_types::SignatureEvidence) -> Self {
        Self {
            location: Location::from(&e.location),
            declared_source: e.declared_source.clone(),
            basis: e.basis.clone(),
            status: e.status.clone(),
            detail: e.detail.clone(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceNode {
    pub id: String,
    pub file: String,
    pub name: String,
    pub qualified_name: String,
    pub kind: String,
    pub location: Location,
    pub fingerprint: String,
    pub signature: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature_evidence: Option<Vec<SignatureEvidence>>,
    pub exported: bool,
    pub test: bool,
    pub generated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub import_resolution: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub import_candidates: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub component: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub type_only: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub callable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_packages: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportRoute {
    pub specifier: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entry_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub implementation_file: Option<String>,
    pub via: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Occurrence {
    pub location: Location,
    pub owner_id: String,
    pub text: String,
    pub fingerprint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route: Option<ImportRoute>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Edge {
    pub id: String,
    pub source: String,
    pub target: String,
    pub kind: String,
    pub evidence: Vec<Location>,
    pub certainty: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub occurrences: Option<Vec<Occurrence>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileInfo {
    pub path: String,
    pub hash: String,
    pub semantic_hash: String,
    pub lines: u32,
    pub exports: IndexMap<String, Option<String>>,
    pub test: bool,
    pub generated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerEntryInfo {
    pub owner: String,
    pub specifier: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Unknown {
    pub file: String,
    pub line: u32,
    pub kind: String,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<Location>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub candidates: Option<Vec<Location>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_signature: Option<Location>,
    #[serde(
        default,
        deserialize_with = "deserialize_present",
        skip_serializing_if = "Option::is_none"
    )]
    pub worker_entry: Option<Option<WorkerEntryInfo>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisMetrics {
    pub files: usize,
    pub nodes: usize,
    pub edges: usize,
    pub calls: usize,
    pub resolved_calls: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub elapsed_ms: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Analysis {
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    pub nodes: Vec<SourceNode>,
    pub edges: Vec<Edge>,
    pub files: Vec<FileInfo>,
    pub unknowns: Vec<Unknown>,
    pub diagnostics: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url_compatibility: Option<String>,
    pub scope: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_note: Option<String>,
    pub inventory: Vec<String>,
    pub metrics: AnalysisMetrics,
}

#[cfg(test)]
mod location_tests {
    use super::Location;

    #[test]
    fn a_location_is_written_in_typescripts_order_with_and_without_end_column() {
        for written in [
            r#"{"file":"a.ts","start":1,"end":2,"line":3,"column":4,"endLine":5,"endColumn":6}"#,
            r#"{"file":"a.ts","line":3,"endLine":5,"column":4,"start":1,"end":2}"#,
            r#"{"file":"a.ts","line":3,"endLine":5,"column":4}"#,
        ] {
            let location: Location = serde_json::from_str(written).unwrap();
            assert_eq!(serde_json::to_string(&location).unwrap(), written);
        }
    }
}
