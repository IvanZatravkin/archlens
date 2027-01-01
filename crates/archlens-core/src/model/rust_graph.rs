//! Mirrors `src/rust/model.ts`: the Cargo crate, module and `use` graph per revision.
//! @feature rust-and-wgsl-analysis

use archlens_types::rust::{
    RustTreeAnchor, RustTreeLimit, RustTreeModule, RustTreeOptional, RustTreeUse, RustTreeWorkspace,
};
use serde::{Deserialize, Serialize};

/// `normal`, `dev` or `build`.
pub type DependencyKind = String;
/// `root`, `file` or `inline`.
pub type RustModuleKind = String;
pub type RustAnchor = RustTreeAnchor;
pub type RustModule = RustTreeModule;
pub type RustUseEdge = RustTreeUse;
pub type RustLimit = RustTreeLimit;

// @topic rust-cargo-analysis
/// Edge identity: a moved line or a changed optional/feature set keeps the same key.
pub fn rust_edge_key(e: &RustEdge) -> String {
    let platform = e.platform.as_deref().unwrap_or("");
    [&e.from, &e.to, &e.kind, &e.dependency_kind, platform].join(" > ")
}

// @topic rust-cargo-analysis
/// Use-edge identity: a moved line keeps the same key.
pub fn rust_use_key(u: &RustUseEdge) -> String {
    [&u.from, &u.to, &u.path].map(String::as_str).join(" > ")
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustCrate {
    /// The package name, or `<name>@<dir>` when names collide across workspaces or standalone crates.
    pub id: String,
    pub manifest: String,
    pub line: u32,
    /// Dependencies on packages outside the workspace: counted, never drawn.
    pub external: u32,
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustEdge {
    pub from: String,
    pub to: String,
    pub kind: String,
    pub dependency_kind: DependencyKind,
    /// The `[target.'…']` key as written; never evaluated.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    /// Present for an optional dependency: the features of `from` that name it directly.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub optional: Option<RustTreeOptional>,
    pub anchor: RustAnchor,
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustGraphSide {
    pub revision: String,
    pub workspaces: Vec<RustTreeWorkspace>,
    pub crates: Vec<RustCrate>,
    pub edges: Vec<RustEdge>,
    /// Absent, as is `uses`, when not recorded: reviews written on 29 November 2026 lack them.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modules: Option<Vec<RustModule>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uses: Option<Vec<RustUseEdge>>,
    pub limits: Vec<RustLimit>,
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustEdgeChange {
    pub change: String,
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base: Option<RustEdge>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head: Option<RustEdge>,
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustModuleChange {
    pub change: String,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base: Option<RustModule>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head: Option<RustModule>,
}

// @topic rust-cargo-analysis
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustUseChange {
    pub change: String,
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base: Option<RustUseEdge>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head: Option<RustUseEdge>,
}

// @topic rust-cargo-analysis
/// A side is absent when its revision captured no Cargo manifest.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustGraphData {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base: Option<RustGraphSide>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head: Option<RustGraphSide>,
    pub changes: Vec<RustEdgeChange>,
    /// Absent, as is `use_changes`, when the sides record no modules and uses.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub module_changes: Option<Vec<RustModuleChange>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub use_changes: Option<Vec<RustUseChange>>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_empty_and_filled_module_lists_are_written_as_read() {
        let side = r#""revision":"a","workspaces":[],"crates":[],"edges":[]"#;
        for graph in [
            format!(r#"{{"head":{{{side},"limits":[]}},"changes":[]}}"#),
            format!(
                r#"{{"head":{{{side},"modules":[],"uses":[],"limits":[]}},"changes":[],"moduleChanges":[],"useChanges":[]}}"#
            ),
            r#"{"changes":[],"moduleChanges":[{"change":"added","id":"m"}]}"#.to_string(),
        ] {
            let read: RustGraphData = serde_json::from_str(&graph).unwrap();
            assert_eq!(serde_json::to_string(&read).unwrap(), graph);
        }
    }
}
