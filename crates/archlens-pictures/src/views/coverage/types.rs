use archlens_core::js::serialize_numbers;
use serde::{Deserialize, Serialize};

// @topic external-input-connectors
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CoverageRevisionStatus {
    Matched,
    Mismatch,
    Unchecked,
    Missing,
}

// @topic external-input-connectors
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FileCoverageStatus {
    Loaded,
    NotLoaded,
    Missing,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverageFileFact {
    pub path: String,
    pub folder: String,
    pub lines: u64,
    pub status: FileCoverageStatus,
    #[serde(serialize_with = "serialize_numbers")]
    pub hits: Option<f64>,
    pub branch_arms: Option<u64>,
    pub unhit_branch_arms: Option<u64>,
    pub churn: u64,
}

// @topic external-input-connectors
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverageFolderFact {
    pub label: String,
    pub files: u64,
    pub not_loaded_files: u64,
    pub lines: u64,
    pub untested_lines: u64,
    pub not_loaded_lines: u64,
    pub cold_branches: u64,
    pub churn: u64,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverageTrackSpec {
    pub key: String,
    pub label: String,
    /// `sqrt` or `linear`.
    pub scale: String,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverageFacts {
    /// `V2`.
    pub view: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coverage_revision: Option<String>,
    pub coverage_revision_status: CoverageRevisionStatus,
    pub coverage_missing: bool,
    /// `lines_desc_then_label`.
    pub sort_key: String,
    pub recent_commits_window: u64,
    pub commits_count: u64,
    pub folder_depth: u32,
    pub tracks: Vec<CoverageTrackSpec>,
    pub notes: Vec<String>,
    pub rows: Vec<CoverageFolderFact>,
    pub files: Vec<CoverageFileFact>,
}

pub const RECENT_COMMITS_WINDOW: usize = 15;
// @topic external-input-connectors
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CoverageOptions {
    pub allow_revision_mismatch: bool,
}
