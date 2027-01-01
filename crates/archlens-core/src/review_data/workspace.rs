//! Captured activity and workspace options stored alongside a review.

use serde::{Deserialize, Serialize};

use super::Location;
use crate::js::deserialize_present;

// @topic git-history-parsing
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityFile {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_path: Option<String>,
    /// Set after rename chaining: the path Git recorded at this commit; `path` is then the newest name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recorded_path: Option<String>,
    pub status: String,
    #[serde(
        default,
        deserialize_with = "deserialize_present",
        skip_serializing_if = "Option::is_none"
    )]
    pub added: Option<Option<u64>>,
    #[serde(
        default,
        deserialize_with = "deserialize_present",
        skip_serializing_if = "Option::is_none"
    )]
    pub removed: Option<Option<u64>>,
}

// @topic git-history-parsing
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoricalEndpoint {
    pub id: String,
    pub file: String,
    pub name: String,
    pub kind: String,
}

// @topic git-history-parsing
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuralEvidence {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<Vec<Location>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<Vec<Location>>,
}

// @topic git-history-parsing
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuralEvent {
    /// Within-snapshot identity; not proof of a semantic move.
    pub key: String,
    pub kind: String,
    pub source: HistoricalEndpoint,
    pub target: HistoricalEndpoint,
    pub change: String,
    pub before_sites: u64,
    pub after_sites: u64,
    pub evidence: StructuralEvidence,
}

// @topic git-history-parsing
/// A loaded history file may leave out any field but its file lists; it stays left out.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeEvent {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub committed_at: Option<String>,
    pub files: Vec<ActivityFile>,
    /// Size-based classification only; never proof of formatting or mechanical intent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub broad: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub structural: Option<Vec<StructuralEvent>>,
}

// @topic git-history-parsing
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryData {
    pub schema_version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub policy: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    pub events: Vec<ChangeEvent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub complete: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub structural_complete: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub broad_threshold: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limitations: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDataOptions {
    /// Only the optional local server can hydrate source lazily. Never a remote URL.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lazy: Option<bool>,
}
