use crate::model::{BucketStep, CaptureAudit};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KindDeltaCounts {
    pub added: u64,
    pub removed: u64,
    pub modified: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedEdgeFact {
    pub src_folder: String,
    pub dst_folder: String,
    pub status: String,
    pub kind: String,
    pub runtime: bool,
    pub flags: Vec<String>,
    pub before_sites: u64,
    pub after_sites: u64,
    pub src_sym: String,
    pub dst_sym: String,
    pub file: String,
    pub line: u32,
    pub dst_file: String,
    pub dst_line: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkPairFact {
    pub src: String,
    pub dst: String,
    pub added: u64,
    pub removed: u64,
    pub modified: u64,
    pub total_changed: u64,
    pub added_runtime: u64,
    pub added_type: u64,
    pub removed_runtime: u64,
    pub removed_type: u64,
    pub modified_runtime: u64,
    pub modified_type: u64,
    pub contract_modified: u64,
    pub route_modified: u64,
    pub usage_modified: u64,
    pub base_runtime: u64,
    pub head_runtime: u64,
    pub upward: bool,
    pub new_cycle: bool,
    pub coral: bool,
    /// `added`, `removed`, `modified` or `both`.
    pub dominant: String,
    /// `a` to `d`.
    pub bucket: String,
    pub by_kind: IndexMap<String, KindDeltaCounts>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkFolderFact {
    pub label: String,
    pub area: String,
    pub tier: u64,
    pub order: u64,
    pub base_files: u64,
    pub head_files: u64,
    pub changed_files: u64,
    pub out_added: u64,
    pub out_removed: u64,
    pub out_modified: u64,
    pub in_added: u64,
    pub in_removed: u64,
    pub in_modified: u64,
    pub added: u64,
    pub added_runtime: u64,
    pub added_type: u64,
    pub added_coral_runtime: u64,
    pub removed: u64,
    pub removed_runtime: u64,
    pub removed_type: u64,
    pub modified: u64,
    pub total_changed: u64,
    pub coral_pairs: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderPair {
    pub src: String,
    pub dst: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkBipartite {
    pub min_changed_edges: u64,
    pub callers: Vec<String>,
    pub targets: Vec<String>,
    pub ribbon_pairs: Vec<FolderPair>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkChangesFacts {
    /// `RV1`.
    pub view: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_revision: Option<String>,
    pub commits_count: u64,
    pub folder_depth: u32,
    /// Production folders before filtering to those with link changes; `folders` lists only the
    /// filtered set unless all were requested.
    pub total_folders: u64,
    pub capture_audit: CaptureAudit,
    pub edge_kinds: Vec<String>,
    pub steps: Vec<BucketStep>,
    pub notes: Vec<String>,
    pub folders: Vec<LinkFolderFact>,
    pub pairs: Vec<LinkPairFact>,
    pub bipartite: LinkBipartite,
    pub edges: Vec<ChangedEdgeFact>,
}

pub const EDGE_KINDS: [&str; 9] = [
    "import",
    "reexport",
    "call",
    "construct",
    "reference",
    "heritage",
    "jsx",
    "type-import",
    "type-reference",
];
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LinkChangesOptions {
    pub all_folders: bool,
}
