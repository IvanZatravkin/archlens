use crate::records::{FlowSide, bool_or_word, string_union};
use archlens_types::rust::RustTreeLimit;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

pub type Crates = ReportCrates;

string_union!(CrateMarker {
    Added = "added",
    Removed = "removed",
    Modified = "modified",
    Unchanged = "unchanged",
});
string_union!(CrateNodeMarker { Added = "added", Removed = "removed", Unchanged = "unchanged" });
// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrateModuleNode {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sub: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focus: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub marker: Option<CrateMarker>,
    pub panel_id: String,
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrateNode {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub panel_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sub: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collapsed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focus: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub marker: Option<CrateNodeMarker>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub modules: Vec<CrateModuleNode>,
}

string_union!(
    /// `DependencyKind | 'mixed'`.
    EdgeDependencyKind { Normal = "normal", Dev = "dev", Build = "build", Mixed = "mixed" }
);

// @topic rust-cargo-analysis
/// `boolean | 'mixed'`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Optionality {
    All(bool),
    Mixed,
}

bool_or_word!(Optionality, All, Mixed, "mixed");

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrateEdge {
    pub id: String,
    pub from: String,
    pub to: String,
    pub marker: CrateMarker,
    pub dependency_kind: EdgeDependencyKind,
    pub optional: Optionality,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub panel_id: String,
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrateUseEdge {
    pub id: String,
    pub from: String,
    pub to: String,
    pub marker: CrateMarker,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub panel_id: String,
}

// @topic rust-cargo-analysis
/// A labelled list of members: a picture band, or a collapsed group listed aside.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CrateBand {
    pub label: String,
    pub members: Vec<String>,
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CrateGraph {
    pub bands: Vec<CrateBand>,
    pub nodes: Vec<CrateNode>,
    pub edges: Vec<CrateEdge>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub uses: Vec<CrateUseEdge>,
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MissingWorkspace {
    pub side: FlowSide,
    pub revision: String,
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CratePathHops {
    pub caption: String,
    pub side: FlowSide,
    pub hops: Vec<String>,
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CrateEvidence {
    pub from: String,
    pub to: String,
    pub side: FlowSide,
    pub file: String,
    pub line: u32,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CrateLimit {
    #[serde(flatten)]
    pub limit: RustTreeLimit,
    pub sides: Vec<FlowSide>,
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportCrates {
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
    /// Sides whose revision captured no Cargo workspace.
    pub missing: Vec<MissingWorkspace>,
    pub picture: CrateGraph,
    /// Collapsed groups with no drawn edge, listed beside the picture.
    pub aside: Vec<CrateBand>,
    pub paths: Vec<CratePathHops>,
    pub evidence: Vec<CrateEvidence>,
    pub undrawn_between: Vec<String>,
    pub undrawn_total: usize,
    pub limits: Vec<CrateLimit>,
    /// Every crate and parsed edge, for the on-demand full picture.
    pub full: CrateGraph,
    pub agent_text: Vec<String>,
}

pub(in crate::sections) use crate::sections::empty_art as attach_art;
