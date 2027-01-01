use crate::model::BucketStep;
use archlens_core::js::serialize_numbers;
use serde::{Deserialize, Serialize};

// @topic cochange-statistics
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoChangeCluster {
    pub start: u64,
    pub end: u64,
    pub folders: Vec<String>,
}

// @topic cochange-statistics
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoChangeFolderFact {
    pub label: String,
    pub active_commits: u64,
}

// @topic cochange-statistics
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoChangePairFact {
    pub a: String,
    pub b: String,
    pub cochange: u64,
    pub runtime_link: bool,
    pub coral: bool,
}

// @topic cochange-statistics
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoChangeFacts {
    /// `V1`.
    pub view: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_revision: Option<String>,
    pub commits_count: u64,
    pub coral_min_commits: u64,
    #[serde(serialize_with = "serialize_numbers")]
    pub cluster_cutoff: f64,
    pub folder_depth: u32,
    pub steps: Vec<BucketStep>,
    pub notes: Vec<String>,
    pub clusters: Vec<CoChangeCluster>,
    pub folders: Vec<CoChangeFolderFact>,
    pub pairs: Vec<CoChangePairFact>,
}

pub const CORAL_MIN_COMMITS: u64 = 6;
pub const CLUSTER_CUTOFF: f64 = 0.8;
// @topic cochange-statistics
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeafOrder {
    pub ordered: Vec<String>,
    pub clusters: Vec<CoChangeCluster>,
    pub order_indices: Vec<usize>,
}
