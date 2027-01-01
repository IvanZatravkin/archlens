//! Mirrors `src/pictures/model.ts`.
//!
//! Edge kinds and statuses are the strings `archlens_core::model` carries. Line numbers, counts of
//! items and tiers are integers; coordinates and sums of measured values are `f64`.

use archlens_core::connectors::model::{ConnectorResult, CoverageInput};
use archlens_core::js::{JsNumbers, serialize_numbers};
use archlens_core::model::ReviewViewsData;
use archlens_core::runtime::model::{RuntimeDeltaFacts, RuntimeFacts};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize, Serializer};

/// The coverage a caller holds: parsed input, or the result of the coverage connector.
#[derive(Clone, Copy, Debug)]
pub enum CoverageSource<'a> {
    Input(&'a CoverageInput),
    Result(&'a ConnectorResult<CoverageInput>),
}

/// The runtime facts a caller holds: the facts, or the result of the runtime connector.
#[derive(Clone, Copy, Debug)]
pub enum RuntimeSource<'a> {
    Facts(&'a RuntimeFacts),
    Result(&'a ConnectorResult<RuntimeFacts>),
}

#[derive(Clone, Copy, Debug)]
pub struct ViewBuildInput<'a> {
    pub report: &'a ReviewViewsData,
    pub coverage: Option<CoverageSource<'a>>,
    pub runtime: Option<RuntimeSource<'a>>,
    pub runtime_delta: Option<&'a RuntimeDeltaFacts>,
    pub allow_revision_mismatch: bool,
    /// `link-changes`: also list production folders without link changes.
    pub all_folders: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GateMode {
    Auto,
    Picture,
    Text,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GateOutcome {
    Picture,
    Text,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureAudit {
    pub schema_version: u32,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_revision: Option<String>,
    pub commits_count: u64,
    pub files_total: u64,
    pub nodes_total: u64,
    pub edges_total: u64,
    pub findings_total: u64,
    pub decisions_present: bool,
    pub decisions_base_functions: u64,
    pub decisions_base_calls: u64,
    pub decisions_head_functions: u64,
    pub decisions_head_calls: u64,
    pub execution_present: bool,
    pub execution_base_procedures: u64,
    pub execution_head_procedures: u64,
}

/// One entry of a size scale: the bucket `a` to `d` and the smallest value in it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BucketStep {
    pub bucket: String,
    pub min: u64,
}

pub(crate) fn serialize_array<const N: usize, S: Serializer>(
    value: &[f64; N],
    s: S,
) -> Result<S::Ok, S::Error> {
    value.to_vec().to_json().serialize(s)
}

// @topic picture-verification
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarText {
    pub text: String,
    pub role: String,
    #[serde(serialize_with = "serialize_numbers")]
    pub x: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub y: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub size: f64,
    pub rotate: bool,
    #[serde(serialize_with = "serialize_array")]
    pub r#box: [f64; 4],
}

// @topic picture-verification
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarMark {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub area: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_units: Option<u64>,
    #[serde(serialize_with = "serialize_array")]
    pub r#box: [f64; 4],
    pub fill: String,
    pub stroke: String,
}

// @topic picture-verification
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarTrack {
    pub key: String,
    pub label: String,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub spine: Option<f64>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub x0: Option<f64>,
    /// `left` or `right`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dir: Option<String>,
    #[serde(serialize_with = "serialize_numbers")]
    pub width: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub max: f64,
    /// `sqrt` or `linear`.
    pub scale: String,
}

// @topic picture-verification
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarRow {
    pub label: String,
    #[serde(serialize_with = "serialize_array")]
    pub y: [f64; 2],
}

// @topic picture-verification
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarCol {
    pub label: String,
    #[serde(serialize_with = "serialize_array")]
    pub x: [f64; 2],
}

// @topic picture-verification
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PictureSidecar {
    #[serde(serialize_with = "serialize_numbers")]
    pub width: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub height: f64,
    pub texts: Vec<SidecarText>,
    pub marks: Vec<SidecarMark>,
    pub submarks: Vec<SidecarMark>,
    /// Always empty.
    pub ribbons: Vec<serde_json::Value>,
    pub rows: Vec<SidecarRow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cols: Option<Vec<SidecarCol>>,
    pub tracks: Vec<SidecarTrack>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub x0: Option<f64>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub y0: Option<f64>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub cell: Option<f64>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub bx0: Option<f64>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub bw: Option<f64>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub max_active: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub labelled_tiles: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PictureRenderResult {
    pub svg: String,
    pub sidecar: PictureSidecar,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct CardBundle {
    pub index: String,
    pub cards: IndexMap<String, String>,
}
