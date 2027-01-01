//! Mirrors `src/workspace/model.ts`: history, projection and view-state models.

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use crate::js::{deserialize_present, serialize_numbers};
use crate::model::{Artifact, NodeDelta};
pub use crate::review_data::workspace::*;

pub const FAMILIES: [&str; 7] = [
    "calls",
    "types",
    "imports",
    "references",
    "inheritance",
    "jsx",
    "crates",
];

/// The relation family of an edge kind.
pub fn family_of(kind: &str) -> &'static str {
    match kind {
        "call" | "construct" => "calls",
        "type-reference" | "type-import" => "types",
        "import" | "reexport" => "imports",
        "heritage" => "inheritance",
        "jsx" => "jsx",
        "crate-dependency" => "crates",
        _ => "references",
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum WorkspaceSelection {
    Node {
        id: String,
    },
    Bundle {
        source: String,
        target: String,
        #[serde(rename = "edgeIds", skip_serializing_if = "Option::is_none")]
        edge_ids: Option<Vec<String>>,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HierarchyNode {
    pub id: String,
    pub name: String,
    pub path: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    pub children: Vec<String>,
    pub status: String,
    pub before: bool,
    pub after: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node: Option<NodeDelta>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifact: Option<Artifact>,
    pub package_root: bool,
    /// Files present only in the history interval are not net additions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_only: Option<bool>,
    pub descendants: u64,
    pub files: u64,
    pub changed_files: u64,
    pub changed_declarations: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationFilter {
    pub family: String,
    pub tests: bool,
    pub generated: bool,
    /// Does not remove retained context nodes or delete evidence from the index.
    pub changes_only: bool,
}

// @topic rect-geometry
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Camera {
    #[serde(serialize_with = "serialize_numbers")]
    pub x: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub y: f64,
}

// @topic rect-geometry
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScaledCamera {
    #[serde(serialize_with = "serialize_numbers")]
    pub x: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub y: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub scale: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceState {
    pub expanded: Vec<String>,
    #[serde(serialize_with = "serialize_numbers")]
    pub limits: IndexMap<String, f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected: Option<WorkspaceSelection>,
    pub view: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub layout: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub guide_category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub guide_cursor: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comparison_area: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comparison_owner: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comparison_level: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comparison_page: Option<u64>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub comparison_scroll: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comparison_camera: Option<Camera>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comparison_scope: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comparison_container: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comparison_context: Option<bool>,
    pub measure: String,
    pub filter: RelationFilter,
    pub query: String,
    pub activity: String,
    /// Inclusive event indices, independent of the fixed net-comparison endpoints.
    pub history_from: i64,
    pub history_to: i64,
    pub include_broad: bool,
    /// Chance level at or below which a co-changing partner counts as significant.
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub history_cutoff: Option<f64>,
    pub detail: String,
    pub camera: ScaledCamera,
    /// Ids pinned for exploration; pinning never excludes other evidence.
    pub pins: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matrix_camera: Option<Camera>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matrix_scope: Option<String>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub detail_scroll: Option<f64>,
    #[serde(
        default,
        deserialize_with = "deserialize_present",
        skip_serializing_if = "Option::is_none"
    )]
    pub runtime_origin: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_mode: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SideMetrics {
    pub relations: u64,
    pub sites: u64,
    pub sources: u64,
    pub files: u64,
    pub targets: u64,
    pub test_tagged: u64,
    pub untagged: u64,
    pub tag_unknown: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FamilyMetrics {
    pub before: SideMetrics,
    pub after: SideMetrics,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleMetrics {
    #[serde(flatten)]
    pub sides: FamilyMetrics,
    pub added: u64,
    pub removed: u64,
    pub retained: u64,
    pub modified: u64,
    pub families: IndexMap<String, FamilyMetrics>,
    /// Every relationship is a Cargo dev-dependency.
    pub dev_only: bool,
    /// Novel direct import routes, not claims of policy violations.
    pub new_direct_routes: u64,
    pub configured_violations: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectedNode {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entity_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    pub label: String,
    pub path: String,
    pub kind: String,
    pub status: String,
    pub children: Vec<String>,
    pub expanded: bool,
    /// A leaf partition holds exactly these source entities and their subtrees.
    pub represented: Vec<String>,
    pub hidden_children: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reveal_parent: Option<String>,
    pub files: u64,
    pub changed_files: u64,
    pub changed_declarations: u64,
    pub internal: u64,
    pub internal_edge_ids: Vec<String>,
    #[serde(serialize_with = "serialize_numbers")]
    pub width: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub height: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationshipBundle {
    pub id: String,
    pub source: String,
    pub target: String,
    pub edge_ids: Vec<String>,
    pub metrics: BundleMetrics,
    pub internal: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceProjection {
    pub nodes: Vec<ProjectedNode>,
    pub roots: Vec<String>,
    pub leaves: Vec<String>,
    pub bundles: Vec<RelationshipBundle>,
    pub internal: Vec<RelationshipBundle>,
    pub representatives: IndexMap<String, String>,
    pub eligible_relations: u64,
    pub filtered_relations: u64,
    pub unknown_endpoints: Vec<String>,
    pub hidden_entities: u64,
    pub key: String,
}

// @topic cochange-statistics
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivitySummary {
    pub events: u64,
    pub changed_files: u64,
    pub added: u64,
    pub removed: u64,
    pub binary_events: u64,
    pub relationships_added: u64,
    pub relationships_removed: u64,
    pub relationships_modified: u64,
    pub event_ids: Vec<String>,
}

// @topic cochange-statistics
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoChange {
    pub path: String,
    /// Commits that changed both the selection and this file.
    pub joint: u64,
    pub selected_events: u64,
    pub other_events: u64,
    pub all_events: u64,
    /// Shared commits expected if this file's commits fell at random among all commits.
    #[serde(serialize_with = "serialize_numbers")]
    pub expected: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub lift: f64,
    /// One-sided hypergeometric tail P(shared >= joint). Co-change is not causality.
    #[serde(serialize_with = "serialize_numbers")]
    pub chance: f64,
    pub event_ids: Vec<String>,
}

// @topic cochange-statistics
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangePartner {
    #[serde(flatten)]
    pub co: CoChange,
    /// Captured edges at the newest revision only; `none` does not prove independence.
    pub relation: String,
    /// Kept out of the ranked list by analyzer tag, or because every shared commit is broad.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fold: Option<String>,
    /// Absent at the newest revision: deleted, or seen only in history.
    pub deleted: bool,
    pub significant: bool,
}

// @topic cochange-statistics
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PartnerWindow {
    pub first: String,
    pub last: String,
    pub commits: u64,
    pub broad_included: bool,
}

// @topic cochange-statistics
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PartnerSlice {
    pub capture: String,
    /// Revision of the captured graph used for the link check.
    pub graph: String,
    pub window: PartnerWindow,
    pub selection: String,
    #[serde(serialize_with = "serialize_numbers")]
    pub cutoff: f64,
    pub partners: Vec<ChangePartner>,
}
