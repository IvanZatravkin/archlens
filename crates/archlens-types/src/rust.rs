use serde::{Deserialize, Serialize};

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustTreeAnchor {
    pub file: String,
    pub line: u32,
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustTreeWorkspace {
    pub manifest: String,
    pub members: Vec<String>,
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustTreeCrate {
    pub id: String,
    pub name: String,
    pub manifest: String,
    pub line: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    pub external: u32,
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustTreeOptional {
    pub features: Vec<String>,
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustTreeDependency {
    pub from: String,
    pub to: String,
    pub dependency_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub optional: Option<RustTreeOptional>,
    pub anchor: RustTreeAnchor,
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustTreeModule {
    pub id: String,
    #[serde(rename = "crate")]
    pub crate_id: String,
    pub target: String,
    pub path: Vec<String>,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    pub file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cfg: Option<String>,
    pub anchor: RustTreeAnchor,
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustTreeUse {
    pub from: String,
    pub from_crate: String,
    pub to: String,
    pub to_crate: String,
    pub path: String,
    #[serde(rename = "pub", skip_serializing_if = "Option::is_none")]
    pub is_pub: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cfg: Option<String>,
    pub anchor: RustTreeAnchor,
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustTreeLimit {
    pub kind: String,
    pub file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    pub detail: String,
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustCrateTree {
    pub workspaces: Vec<RustTreeWorkspace>,
    pub crates: Vec<RustTreeCrate>,
    pub dependencies: Vec<RustTreeDependency>,
    pub modules: Vec<RustTreeModule>,
    pub uses: Vec<RustTreeUse>,
    pub limits: Vec<RustTreeLimit>,
}
