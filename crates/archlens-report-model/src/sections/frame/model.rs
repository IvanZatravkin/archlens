use crate::doc::Raw;
use crate::records::{
    AccessDirection, FlowSide, FrameCoalesces, FrameHazard, FrameProofLevel, FrameScope,
    FrameStepMeasurement, InputRevisionStatus, deserialize_raw, deserialize_required_raw,
};
use archlens_core::connectors::model::{FrameAccessMode, GpuFrameMeasuredFlags, GpuFrameScenario};
use archlens_core::js;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub type Frame = ReportFrame;

// @topic external-input-connectors
pub fn format_scenario_summary(scenario: &GpuFrameScenario) -> String {
    if scenario.is_empty() {
        return "unspecified".into();
    }
    let size = match (scenario.get("width"), scenario.get("height")) {
        (Some(Value::Number(width)), Some(Value::Number(height))) => {
            Some(format!("{}x{}", scalar(width), scalar(height)))
        }
        _ => None,
    };
    js::object_entries(scenario)
        .into_iter()
        .filter_map(|(key, value)| match (&size, key.as_str()) {
            (Some(size), "width") => Some(size.clone()),
            (Some(_), "height") => None,
            _ => Some(format!("{key}={}", scenario_value(value))),
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn scalar(number: &serde_json::Number) -> String {
    js::number_to_string(number.as_f64().unwrap_or(f64::NAN))
}

/// `String(v)` for the string, number or boolean the connector accepts.
fn scenario_value(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => scalar(number),
        other => other.to_string(),
    }
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameGpuRun {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    pub backend: String,
    pub scope: FrameScope,
    pub scenario: GpuFrameScenario,
    pub measured: GpuFrameMeasuredFlags,
    pub revision_status: InputRevisionStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision_detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missing_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    pub unmatched_passes: Vec<String>,
}

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameAccessModel {
    pub id: String,
    pub direction: AccessDirection,
    pub resource: String,
    #[serde(deserialize_with = "deserialize_required_raw")]
    pub resource_title: Raw,
    pub mode: FrameAccessMode,
    #[serde(deserialize_with = "deserialize_required_raw")]
    pub version: Raw,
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
    pub proof: FrameProofLevel,
    pub proof_detail: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub caption: Option<Raw>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hazard: Option<bool>,
    pub panel_id: String,
}

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameResourceVersionNode {
    pub id: String,
    pub resource: String,
    #[serde(deserialize_with = "deserialize_required_raw")]
    pub version: Raw,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sub: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seeded: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hazard: Option<bool>,
    pub panel_id: String,
}

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameStepModel {
    pub id: String,
    pub order: usize,
    #[serde(deserialize_with = "deserialize_required_raw")]
    pub title: Raw,
    #[serde(deserialize_with = "deserialize_required_raw")]
    pub kind: Raw,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub guard: Option<Raw>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coalesces: Option<FrameCoalesces>,
    pub measurements: Vec<FrameStepMeasurement>,
    pub reads: Vec<FrameAccessModel>,
    pub writes: Vec<FrameAccessModel>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub caption: Option<Raw>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hazard: Option<bool>,
    pub panel_id: String,
}

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportFrame {
    #[serde(deserialize_with = "deserialize_required_raw")]
    pub title: Raw,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub caption: Option<Raw>,
    pub side: FlowSide,
    pub gpu_runs: Vec<FrameGpuRun>,
    pub resources: Vec<FrameResourceVersionNode>,
    pub steps: Vec<FrameStepModel>,
    pub hazards: Vec<FrameHazard>,
}

pub(in crate::sections) use crate::sections::empty_art as attach_art;
