//! Mirrors `src/runtime/model.ts`: runtime facts, deltas and the profile and coverage inputs.

use indexmap::{IndexMap, IndexSet};
use serde::{Deserialize, Serialize};

use crate::js::serialize_numbers;
pub use crate::review_data::runtime::*;

/// Injected source-map lookup from a generated 0-based line and column to the original source.
pub type SourceMapLookup<'a> = dyn Fn(&str, u32, u32) -> Option<SourceMapLookupEntry> + 'a;

// @topic source-map-runtime
/// The captured head graph runtime facts are attributed to.
#[derive(Default)]
pub struct RuntimeCapturedGraph<'a> {
    pub captured_files: IndexSet<String>,
    /// Directed file links (`callerFile\0calleeFile`) at the captured head revision.
    pub file_import_links: IndexSet<String>,
    /// Folder resolver; `None` groups by `folder_depth` path segments under `src/`.
    pub folder_of: Option<&'a dyn Fn(&str) -> String>,
    /// Sub-folder resolver one level deeper than `folder_of`.
    pub subfolder_of: Option<&'a dyn Fn(&str) -> String>,
    pub head_revision: Option<String>,
    pub sources_head: Option<IndexMap<String, String>>,
    pub file_hashes: Option<IndexMap<String, String>>,
}

// @topic source-map-runtime
pub struct RuntimeAnalyzeInput<'a> {
    pub cpu_profile: CpuProfile,
    pub coverage: Option<V8Coverage>,
    pub bundles: Vec<RuntimeBundleSpec>,
    pub source_map_lookup: &'a SourceMapLookup<'a>,
    pub graph: RuntimeCapturedGraph<'a>,
    pub source_root: Option<String>,
    pub profile_revision: Option<String>,
    pub command: Option<String>,
    pub chrome_version: Option<String>,
    pub folder_depth: Option<u32>,
    /// Check status lines (revision, content, missing inputs) prepended before the window status.
    pub status_lines: Vec<String>,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceMapLookupEntry {
    pub original_source: String,
    /// 0-based line, when the source map provides it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_column: Option<u32>,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CpuProfileCallFrame {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub function_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub script_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// -1 for frames without a source position.
    pub line_number: i64,
    pub column_number: i64,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CpuProfileNode {
    pub id: i64,
    pub call_frame: CpuProfileCallFrame,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<i64>>,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CpuProfile {
    pub nodes: Vec<CpuProfileNode>,
    pub samples: Vec<i64>,
    #[serde(serialize_with = "serialize_numbers")]
    pub time_deltas: Vec<Option<f64>>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub start_time: Option<f64>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub end_time: Option<f64>,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct V8CoverageRange {
    pub start_offset: u64,
    pub end_offset: u64,
    #[serde(serialize_with = "serialize_numbers")]
    pub count: f64,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct V8CoverageFunction {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub function_name: Option<String>,
    /// `None` when the input gives none, which analysis refuses.
    pub ranges: Option<Vec<V8CoverageRange>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_block_coverage: Option<bool>,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct V8CoverageScript {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub script_id: Option<String>,
    pub url: String,
    pub functions: Vec<V8CoverageFunction>,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct V8Coverage {
    pub result: Vec<V8CoverageScript>,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeBundleSpec {
    /// Script identifier or bundle path used to match profile and coverage URLs.
    pub url: String,
    pub has_source_map: bool,
    /// Bundle text for coverage offset-to-position conversion.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}
