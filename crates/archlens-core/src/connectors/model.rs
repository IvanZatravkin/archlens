//! Captured input manifests and the results returned by connectors.

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

pub use crate::review_data::connectors::*;

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeBundleEntry {
    pub bundle_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_map_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_map_sha256: Option<String>,
}

// @topic source-map-runtime
/// Shape of `runtime.json` written by a project's capture probe.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeManifest {
    pub schema_version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    pub cpu_profile_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cpu_profile_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coverage_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coverage_sha256: Option<String>,
    pub bundles: Vec<RuntimeBundleEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_root: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_versions: Option<IndexMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputsManifestEntry {
    pub kind: String,
    pub path: String,
    pub sha256: String,
    /// Only for `gates` and `test-results`: the id that pairs this source across base and head.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suite: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_versions: Option<IndexMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
}

// @topic external-input-connectors
/// Unified `archlens-inputs.json` manifest pointing at inert project inputs.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputsManifest {
    pub schema_version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    pub inputs: Vec<InputsManifestEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_versions: Option<IndexMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
}
