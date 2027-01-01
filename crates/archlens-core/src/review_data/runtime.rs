//! Runtime facts and deltas stored in reviews.

use serde::{Deserialize, Serialize};

use crate::js::{deserialize_present, serialize_numbers};

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeLandingFact {
    /// Callee sub-folder label, or `<calleeFolder>/(files)` when direct files mix with sub-folders.
    pub folder: String,
    /// Union of sample durations (ms) containing callerFolder -> this callee sub-folder.
    #[serde(serialize_with = "serialize_numbers")]
    pub union_ms: f64,
    /// Share of captured-file time in [0, 1].
    #[serde(serialize_with = "serialize_numbers")]
    pub share: f64,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeRouteFact {
    pub caller_folder: String,
    pub callee_folder: String,
    /// Union of sample durations (ms) containing caller -> callee; overlapping frames count once.
    #[serde(serialize_with = "serialize_numbers")]
    pub union_ms: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub share: f64,
    /// Call count from V8 precise coverage; null when coverage input is missing.
    #[serde(serialize_with = "serialize_numbers")]
    pub calls: Option<f64>,
    /// True when no head import link connects the two folders in that direction.
    pub no_import: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_pairs: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub landings: Option<Vec<RuntimeLandingFact>>,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeFolderFact {
    pub folder: String,
    /// Self time (ms) of samples whose top captured frame sits in this folder.
    #[serde(serialize_with = "serialize_numbers")]
    pub self_ms: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub self_share: f64,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub stack_ms: Option<f64>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub stack_share: Option<f64>,
    #[serde(
        default,
        deserialize_with = "deserialize_present",
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub calls: Option<Option<f64>>,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeTimeBreakdown {
    #[serde(serialize_with = "serialize_numbers")]
    pub total_ms: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub captured_ms: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub external_ms: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub unmapped_ms: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub captured_share: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub external_share: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub unmapped_share: f64,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeFilePairFact {
    pub caller_file: String,
    pub callee_file: String,
    pub caller_folder: String,
    pub callee_folder: String,
    #[serde(serialize_with = "serialize_numbers")]
    pub union_ms: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub share: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub calls: Option<f64>,
    pub no_import: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeFacts {
    pub schema_version: u32,
    pub view: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chrome_version: Option<String>,
    pub folder_depth: u32,
    pub coverage_missing: bool,
    pub unmapped_scripts: u64,
    pub ambiguous_sources: u64,
    pub breakdown: RuntimeTimeBreakdown,
    pub routes: Vec<RuntimeRouteFact>,
    pub folders: Vec<RuntimeFolderFact>,
    /// Sub-folder breakdown one level deeper than `folderDepth`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subfolders: Option<Vec<RuntimeFolderFact>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_pairs: Option<Vec<RuntimeFilePairFact>>,
    pub status_lines: Vec<String>,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeDeltaThreshold {
    /// Minimum absolute share delta inside max(absFloor, relativeFactor * max(base, head)).
    #[serde(serialize_with = "serialize_numbers")]
    pub abs_floor: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub relative_factor: f64,
    /// Minimum max(baseShare, headShare) before anything is marked hotter or cooler.
    #[serde(serialize_with = "serialize_numbers")]
    pub min_share_floor: f64,
    /// Provenance of the measured noise threshold.
    pub source: String,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeDeltaRouteFact {
    pub caller_folder: String,
    pub callee_folder: String,
    pub presence: String,
    pub verdict: String,
    #[serde(serialize_with = "serialize_numbers")]
    pub base_share: Option<f64>,
    #[serde(serialize_with = "serialize_numbers")]
    pub head_share: f64,
    /// headShare - baseShare; null in single-profile snapshot mode.
    #[serde(serialize_with = "serialize_numbers")]
    pub share_delta: Option<f64>,
    #[serde(serialize_with = "serialize_numbers")]
    pub base_union_ms: Option<f64>,
    #[serde(serialize_with = "serialize_numbers")]
    pub head_union_ms: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub base_calls: Option<f64>,
    #[serde(serialize_with = "serialize_numbers")]
    pub head_calls: Option<f64>,
    pub no_import: bool,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeDeltaFolderFact {
    pub folder: String,
    pub presence: String,
    pub verdict: String,
    #[serde(serialize_with = "serialize_numbers")]
    pub base_self_share: Option<f64>,
    #[serde(serialize_with = "serialize_numbers")]
    pub head_self_share: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub self_share_delta: Option<f64>,
    #[serde(serialize_with = "serialize_numbers")]
    pub base_self_ms: Option<f64>,
    #[serde(serialize_with = "serialize_numbers")]
    pub head_self_ms: f64,
    #[serde(
        default,
        deserialize_with = "deserialize_present",
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub base_stack_share: Option<Option<f64>>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub head_stack_share: Option<f64>,
    #[serde(
        default,
        deserialize_with = "deserialize_present",
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub stack_share_delta: Option<Option<f64>>,
    #[serde(serialize_with = "serialize_numbers")]
    pub base_calls: Option<f64>,
    #[serde(serialize_with = "serialize_numbers")]
    pub head_calls: Option<f64>,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeDeltaProfileSummary {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    pub coverage_missing: bool,
    #[serde(serialize_with = "serialize_numbers")]
    pub captured_share: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub external_share: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub unmapped_share: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub total_ms: f64,
    pub status_lines: Vec<String>,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeDeltaFacts {
    pub schema_version: u32,
    pub view: String,
    pub mode: String,
    pub folder_depth: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_revision: Option<String>,
    pub ancestry: String,
    pub scenario: String,
    pub head_profile: RuntimeDeltaProfileSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_profile: Option<RuntimeDeltaProfileSummary>,
    pub threshold: RuntimeDeltaThreshold,
    /// Explicit claim statement, such as "no base profile: no change claim".
    pub claim_note: String,
    pub warnings: Vec<String>,
    pub routes: Vec<RuntimeDeltaRouteFact>,
    pub folders: Vec<RuntimeDeltaFolderFact>,
    pub status_lines: Vec<String>,
}
