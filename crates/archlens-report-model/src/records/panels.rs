use super::{
    ArrowFlowCheck, ArrowKind, ArrowProofLevel, ArrowProofModel, ArrowTypeCheck, CodeSnippet,
    ExploreItem, FlowSide, FrameProofLevel, InputRevisionStatus, Marker, PortModel,
    ReportTypeModel, ResolvedAnchor, deserialize_raw, deserialize_required_raw, string_union,
};
use crate::doc::{NodeId, Raw};
use archlens_core::FrameCallShapeConfig;
use archlens_core::connectors::model::{FrameAccessMode, FrameLoadOp};
use archlens_core::js::serialize_numbers;
use archlens_core::js_regex::UserPattern;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

// @topic report-claim-checking
#[derive(Clone, Debug)]
pub struct CheckedAccessInfo {
    pub proof: FrameProofLevel,
    pub proof_detail: String,
    pub anchors: Vec<ResolvedAnchor>,
    pub conflicts: Option<Vec<String>>,
}

// @topic report-claim-checking
#[derive(Clone, Debug)]
pub struct CheckedCoalesce {
    pub anchors: Vec<ResolvedAnchor>,
    pub proof: FrameProofLevel,
    pub proof_detail: String,
}

// @topic report-claim-checking
#[derive(Clone, Debug)]
pub struct FrameCheckState {
    pub side: FlowSide,
    pub resource_anchors: IndexMap<NodeId, Vec<ResolvedAnchor>>,
    pub step_anchors: IndexMap<NodeId, Vec<ResolvedAnchor>>,
    /// By authored step.
    pub coalesce_anchors: IndexMap<NodeId, CheckedCoalesce>,
    pub accesses: IndexMap<NodeId, CheckedAccessInfo>,
    pub hazards: Vec<FrameHazard>,
    /// The config's call-shape rules, compiled once for the check and the panels.
    pub rules: Vec<CallShapeRule>,
}

// @topic report-claim-checking
/// A config rule with its pattern compiled, where it is a regex.
#[derive(Clone, Debug)]
pub struct CallShapeRule {
    pub config: FrameCallShapeConfig,
    pub regex: Option<UserPattern>,
}

string_union!(FrameScope { Partial = "partial", FullFrame = "full-frame" });

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameStepMeasurement {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    pub scenario_label: String,
    pub scope: FrameScope,
    pub revision_status: InputRevisionStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision_detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(serialize_with = "serialize_numbers")]
    pub recorded_ops: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(serialize_with = "serialize_numbers")]
    pub encoded_passes: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(serialize_with = "serialize_numbers")]
    pub duration_us: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub load_op: Option<FrameLoadOp>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub store_op: Option<String>,
}

string_union!(AccessDirection { Read = "read", Write = "write" });

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameCoalesces {
    pub proof: FrameProofLevel,
    pub proof_detail: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub caption: Option<Raw>,
}

string_union!(FrameHazardKind {
    SamePassReadWrite = "same-pass-read-write",
    UnproducedVersion = "unproduced-version",
});

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameHazard {
    pub kind: FrameHazardKind,
    pub step_id: String,
    pub resource: String,
    #[serde(deserialize_with = "deserialize_required_raw")]
    pub version: Raw,
    /// Always `consistency`.
    pub proof: FrameProofLevel,
    pub message: String,
}

string_union!(FramePanelRole { Step = "step", Resource = "resource", Access = "access" });

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportFramePanelInfo {
    pub role: FramePanelRole,
    pub proof: FrameProofLevel,
    pub proof_detail: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub kind: Option<Raw>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub guard: Option<Raw>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coalesces: Option<FrameCoalesces>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub measurements: Vec<FrameStepMeasurement>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision_status: Option<InputRevisionStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision_detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direction: Option<AccessDirection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<FrameAccessMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub version: Option<Raw>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub load_op: Option<Raw>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub store_op: Option<Raw>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub slot: Option<Raw>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub format: Option<Raw>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub size: Option<Raw>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seeded: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hazard: Option<String>,
}

string_union!(TimingUnit { Us = "us", Ms = "ms", S = "s" });
string_union!(TimingPanelKind {
    Side = "side",
    Track = "track",
    Span = "span",
    Instant = "instant",
});
string_union!(TimingStatus {
    Measured = "measured",
    Unmeasured = "unmeasured",
    NotMeasured = "not-measured",
    Instant = "instant",
});

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportTimingPanelInfo {
    pub side: FlowSide,
    pub kind: TimingPanelKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track_id: Option<String>,
    pub track_label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub span_name: Option<String>,
    pub status: TimingStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(serialize_with = "serialize_numbers")]
    pub start_us: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(serialize_with = "serialize_numbers")]
    pub dur_us: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(serialize_with = "serialize_numbers")]
    pub raw_ts_us: Option<f64>,
    pub unit: TimingUnit,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run: Option<String>,
    pub revision_status: InputRevisionStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision_detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(serialize_with = "serialize_numbers")]
    pub resolution_us: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missing_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(serialize_with = "serialize_numbers")]
    pub line: Option<f64>,
}

string_union!(PanelKind {
    Lane = "lane",
    Box = "box",
    Arrow = "arrow",
    Timing = "timing",
    Frame = "frame",
    Port = "port",
    Type = "type",
    Bundle = "bundle",
});
string_union!(PanelMarker {
    Added = "added",
    Modified = "modified",
    Moved = "moved",
    Removed = "removed",
});

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Movement {
    /// Absent where the authored lane is unknown; the outputs print that differently.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PanelMessage {
    pub id: String,
    pub from: String,
    pub to: String,
    pub movement: String,
}

/// A backward wire into an input port, listed in the port's click panel.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackItem {
    pub arrow_id: String,
    pub label: String,
    pub proof: ArrowProofLevel,
    pub panel_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub type_check: Option<ArrowTypeCheck>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flow_check: Option<ArrowFlowCheck>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleItem {
    pub arrow_title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_port: Option<PortModel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_port: Option<PortModel>,
    pub proof: ArrowProofLevel,
    pub proof_detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub type_check: Option<ArrowTypeCheck>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flow_check: Option<ArrowFlowCheck>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PanelBundle {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_title: Option<String>,
    pub items: Vec<BundleItem>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportPanel {
    pub id: String,
    pub kind: PanelKind,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub marker: Option<PanelMarker>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub moved: Option<Movement>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub authored: Option<Raw>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<PanelMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timing: Option<ReportTimingPanelInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frame: Option<ReportFramePanelInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<PortModel>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub feedback_items: Vec<FeedbackItem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub type_def: Option<ReportTypeModel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub arrow_proof: Option<ArrowProofModel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle: Option<PanelBundle>,
    pub code: Vec<CodeSnippet>,
    pub explore: Vec<ExploreItem>,
}

string_union!(ElementKind { Box = "box", Arrow = "arrow" });

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportElement {
    pub id: String,
    pub kind: ElementKind,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sub: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lane: Option<String>,
    /// Authored row: orders boxes top-down inside their lane.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(serialize_with = "serialize_numbers")]
    pub row: Option<f64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub inputs: Vec<PortModel>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub outputs: Vec<PortModel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub zoom: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_port: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_port: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backward: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub convert: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub arrow_kind: Option<ArrowKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub arrow_proof: Option<ArrowProofModel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub marker: Option<Marker>,
    pub refs: Vec<String>,
    pub panel_id: String,
}
