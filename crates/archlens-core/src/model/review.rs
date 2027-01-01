use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use super::flows::ChangeFlowsModel;
use super::{
    Analysis, AnalysisMetrics, Edge, ExecutionSnapshot, FileInfo, FlowSnapshot, Location,
    RustGraphData, SourceNode, Unknown,
};
use crate::js::serialize_numbers;
use crate::review_data::connectors::{ConnectorResult, FrameAccessMode, FrameLoadOp};
use crate::review_data::diagram::DiagramsData;
use crate::review_data::runtime::{RuntimeDeltaFacts, RuntimeFacts};
use crate::review_data::workspace::{HistoryData, WorkspaceDataOptions};

// ---- Review, Diff & Folder-Tree models (mirrors src/core/model.ts & src/review/model.ts) ----

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeDelta {
    #[serde(flatten)]
    pub node: SourceNode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<SourceNode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<SourceNode>,
    pub status: String,
    pub api_changed: Option<bool>,
    pub impact: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub distance: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EdgeChanges {
    pub topology: String,
    pub usage: bool,
    pub route: bool,
    pub contract: Option<bool>,
    pub context: bool,
    pub before_sites: usize,
    pub after_sites: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EdgeDelta {
    #[serde(flatten)]
    pub edge: Edge,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<Edge>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<Edge>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changes: Option<EdgeChanges>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDelta {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<FileInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<FileInfo>,
    pub status: String,
    pub formatting_only: bool,
    pub changed_exports: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Finding {
    pub kind: String,
    pub severity: String,
    pub title: String,
    pub detail: String,
    pub node_ids: Vec<String>,
    pub edge_ids: Vec<String>,
    pub evidence: Vec<Location>,
    pub id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisMeta {
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    pub diagnostics: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url_compatibility: Option<String>,
    pub scope: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_note: Option<String>,
    pub inventory: Vec<String>,
    pub metrics: AnalysisMetrics,
}

impl From<&Analysis> for AnalysisMeta {
    fn from(a: &Analysis) -> Self {
        Self {
            label: a.label.clone(),
            revision: a.revision.clone(),
            diagnostics: a.diagnostics.clone(),
            base_url_compatibility: a.base_url_compatibility.clone(),
            scope: a.scope.clone(),
            scope_note: a.scope_note.clone(),
            inventory: a.inventory.clone(),
            metrics: a.metrics.clone(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewSummary {
    pub changed_files: usize,
    pub formatting_only: usize,
    pub changed_symbols: usize,
    pub added_edges: usize,
    pub removed_edges: usize,
    pub impacted_unchanged: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewPolicy {
    pub rules: Vec<archlens_types::Rule>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewUnknowns {
    pub base: Vec<Unknown>,
    pub head: Vec<Unknown>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewSources {
    pub base: IndexMap<String, String>,
    pub head: IndexMap<String, String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    pub schema_version: u32,
    pub tool_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub policy: Option<ReviewPolicy>,
    pub title: String,
    pub fingerprint: String,
    pub base: AnalysisMeta,
    pub head: AnalysisMeta,
    pub nodes: Vec<NodeDelta>,
    pub edges: Vec<EdgeDelta>,
    pub files: Vec<FileDelta>,
    pub findings: Vec<Finding>,
    pub unknowns: ReviewUnknowns,
    pub sources: ReviewSources,
    /// True only when `sources.base` and `sources.head` came from one in-memory snapshot;
    /// disk-loaded reviews deserialize separate maps and leave this false (matching JS `===`).
    #[serde(skip)]
    pub sources_shared: bool,
    pub summary: ReviewSummary,
    pub limitations: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Artifact {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_path: Option<String>,
    pub category: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<archlens_types::CapturedEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<archlens_types::CapturedEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub presence_uncertain: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub patch: Option<PatchEvidence>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionData {
    pub schema_version: u32,
    pub base: ExecutionSnapshot,
    pub head: ExecutionSnapshot,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionData {
    pub schema_version: u32,
    pub base: FlowSnapshot,
    pub head: FlowSnapshot,
}

/// Optional offline diff evidence; never a complete compiler input.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchEvidence {
    pub base_revision: String,
    pub head_revision: String,
    pub text: String,
    pub source: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameCallShapeConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<FrameAccessMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direction: Option<String>,
    pub pattern: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub r#match: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub load_op: Option<FrameLoadOp>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub call_shapes: Option<Vec<FrameCallShapeConfig>>,
}

/// A WGSL preamble: a captured file, or a string constant of a captured Rust file.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum WgslPreambleSource {
    File(String),
    Constant {
        file: String,
        #[serde(rename = "rustConst", skip_serializing_if = "Option::is_none")]
        rust_const: Option<String>,
    },
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WgslComposeRule {
    pub shaders: Vec<String>,
    pub preamble: Vec<WgslPreambleSource>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WgslConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compose: Option<Vec<WgslComposeRule>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Point {
    #[serde(serialize_with = "serialize_numbers")]
    pub x: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub y: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagramNode {
    pub id: String,
    pub label: String,
    pub detail: String,
    pub status: String,
    pub member_ids: Vec<String>,
    pub count: u64,
    #[serde(serialize_with = "serialize_numbers")]
    pub x: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub y: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub width: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub height: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagramEdge {
    pub id: String,
    pub source: String,
    pub target: String,
    pub status: String,
    pub kinds: Vec<String>,
    pub member_ids: Vec<String>,
    pub points: Vec<Point>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagram {
    pub level: String,
    pub nodes: Vec<DiagramNode>,
    pub edges: Vec<DiagramEdge>,
    #[serde(serialize_with = "serialize_numbers")]
    pub width: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub height: f64,
    pub omitted: u64,
    pub layout: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    #[serde(flatten)]
    pub review: Review,
    pub diagrams: Vec<Diagram>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum MeasuredSideResult<F> {
    // Tried first: a derived struct would also accept an array, field by position.
    Many(Vec<ConnectorResult<F>>),
    One(Box<ConnectorResult<F>>),
}

/// `asMeasuredList`: the results of a side, none when it is absent.
pub fn as_measured_list<F>(value: Option<&MeasuredSideResult<F>>) -> Vec<&ConnectorResult<F>> {
    match value {
        None => Vec::new(),
        Some(MeasuredSideResult::Many(list)) => list.iter().collect(),
        Some(MeasuredSideResult::One(one)) => vec![one],
    }
}
/// One connector result, or one per measured suite.
/// The base and head values of a per-side input.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sides<T> {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head: Option<T>,
}

macro_rules! review_views {
    ($raw:ident Head $raw_facts:path, $($field:ident $storage:ident $facts:path,)+) => {
        #[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
        #[serde(rename_all = "camelCase")]
        pub struct ReviewViewsData {
            pub schema_version: u32,
            /// Captured package roots; presentation grouping, not runtime ownership.
            #[serde(skip_serializing_if = "Option::is_none")]
            pub module_roots: Option<Vec<String>>,
            #[serde(skip_serializing_if = "Option::is_none")]
            pub execution: Option<ExecutionData>,
            #[serde(skip_serializing_if = "Option::is_none")]
            pub decisions: Option<DecisionData>,
            /// Linked diagrams checked at the head revision.
            #[serde(skip_serializing_if = "Option::is_none")]
            pub diagrams: Option<DiagramsData>,
            #[serde(skip_serializing_if = "Option::is_none")]
            pub frame_config: Option<FrameConfig>,
            #[serde(skip_serializing_if = "Option::is_none")]
            pub wgsl_config: Option<WgslConfig>,
            pub title: String,
            pub review: Review,
            pub artifacts: Vec<Artifact>,
            pub inventory_complete: bool,
            pub note: String,
            #[serde(skip_serializing_if = "Option::is_none")]
            pub change_flows: Option<ChangeFlowsModel>,
            #[serde(skip_serializing_if = "Option::is_none")]
            pub runtime: Option<RuntimeFacts>,
            #[serde(skip_serializing_if = "Option::is_none")]
            pub runtime_delta: Option<RuntimeDeltaFacts>,
            #[serde(skip_serializing_if = "Option::is_none")]
            pub $raw: Option<ConnectorResult<$raw_facts>>,
            $(
                #[serde(skip_serializing_if = "Option::is_none")]
                pub $field: Option<Sides<$storage<$facts>>>,
            )+
            /// Optional first-parent activity, separate from the endpoint comparison.
            #[serde(skip_serializing_if = "Option::is_none")]
            pub history: Option<HistoryData>,
            /// Cargo crate graph per side; absent when neither revision has a workspace.
            #[serde(skip_serializing_if = "Option::is_none")]
            pub rust: Option<RustGraphData>,
            #[serde(skip_serializing_if = "Option::is_none")]
            pub workspace: Option<WorkspaceDataOptions>,
            #[serde(skip_serializing_if = "Option::is_none")]
            pub initial_function: Option<String>,
        }
    };
}

crate::format_list::with_formats!(measured review_views);
