//! Mirrors `src/summaries/model.ts`.
//! @feature folder-summary-trees

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use archlens_core::js::serialize_numbers;
use archlens_core::model::{Edge, FileInfo, SourceNode};

pub const SUMMARIES_SCHEMA_VERSION: u32 = 1;
pub const SUMMARIES_GENERATOR_VERSION: &str = "v2r3";
pub const DEFAULT_SUMMARY_DEPTH: f64 = 3.0;
pub const DEFAULT_SUMMARY_MAX_TOKENS: f64 = 350.0;
pub const DEFAULT_SUMMARY_LAYOUT: SummariesLayout = SummariesLayout::Flat;
pub const TREE_SUMMARY_FILENAME: &str = "ARCHLENS.md";
pub const TREE_IGNORE_FILENAME: &str = ".ignore";
pub const TREE_IGNORE_LINE: &str = "!ARCHLENS.md";
pub const SUGGESTED_ROOT_CLAUDE_LINE: &str = "Each folder may contain an ARCHLENS.md: a generated summary of that folder (its revision is in the first line). Read it when you need orientation in that folder; it may be stale if the folder changed since.";

// @topic summary-tree-encoding
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SummariesLayout {
    Flat,
    Tree,
}

// @topic summary-tree-encoding
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummariesInput {
    pub repo_name: String,
    pub revision: Option<String>,
    pub pinned: bool,
    #[serde(serialize_with = "serialize_numbers")]
    pub depth: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub max_tokens: f64,
    pub nodes: Vec<SourceNode>,
    pub edges: Vec<Edge>,
    pub files: Vec<FileInfo>,
    pub package_jsons: IndexMap<String, String>,
    /// Repo-relative source texts used to extract file role comments without disk I/O.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sources: Option<IndexMap<String, String>>,
    pub config_files_count: usize,
    pub module_roots: Vec<String>,
    /// True when `SourceNode::external_packages` was populated by the analysis; false falls back
    /// to file-level package edges.
    pub has_decl_ext_packages: bool,
}

// @topic summary-tree-encoding
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryPointFact {
    pub label: String,
    pub file: String,
    pub reason: String,
}

// @topic summary-tree-encoding
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportFact {
    pub id: String,
    pub name: String,
    pub file: String,
    pub line: u32,
    pub kind: String,
    pub sig: String,
    pub callable: bool,
    pub is_type: bool,
}

// @topic summary-tree-encoding
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryExportFact {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sig: Option<String>,
}

// @topic summary-tree-encoding
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleEdgeCountFact {
    pub physical_dir: String,
    pub total: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbols: Option<Vec<String>>,
}

// @topic summary-tree-encoding
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WidelyUsedFact {
    pub name: String,
    pub physical_dir: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
}

// @topic summary-tree-encoding
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryFileFact {
    pub file: String,
    pub lines: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
}

// @topic summary-tree-encoding
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReusableHelperFact {
    pub name: String,
    pub sig: String,
    pub kind: String,
    pub file: String,
    pub line: u32,
    #[serde(serialize_with = "serialize_numbers")]
    pub score: f64,
}

// @topic summary-tree-encoding
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestCommandFact {
    pub file: String,
    pub command: String,
    pub own: bool,
}

// @topic summary-tree-encoding
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtPackageFact {
    pub name: String,
    pub count: usize,
}

// @topic summary-tree-encoding
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleSummaryFacts {
    pub physical_dir: String,
    pub module: String,
    pub slug: String,
    pub files_count: usize,
    pub lines: u64,
    pub fan_in_m: usize,
    pub fan_in_e: usize,
    pub fan_out_m: usize,
    pub fan_out_e: usize,
    pub files: Vec<SummaryFileFact>,
    pub entry_points: Vec<EntryPointFact>,
    pub exports: Vec<SummaryExportFact>,
    pub depends_on: Vec<ModuleEdgeCountFact>,
    pub ext_packages: Vec<ExtPackageFact>,
    pub depended_on_by: Vec<ModuleEdgeCountFact>,
    pub widely_used: Vec<WidelyUsedFact>,
    pub reusable_helpers: Vec<ReusableHelperFact>,
    pub tests: Vec<TestCommandFact>,
}

// @topic summary-tree-encoding
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RootAreaFact {
    pub area: String,
    pub modules: usize,
    pub files: usize,
    pub lines: u64,
}

// @topic summary-tree-encoding
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcludedStats {
    pub test_files: usize,
    pub generated_files: usize,
    pub config_files: usize,
}

// @topic summary-tree-encoding
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RootSummaryFacts {
    pub prod_files_count: usize,
    pub total_lines: u64,
    pub module_count: usize,
    pub cross_module_edge_count: usize,
    pub top_areas: Vec<RootAreaFact>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_manager: Option<String>,
    pub check_commands: Vec<String>,
    pub tooling_entries: Vec<String>,
    pub excluded_stats: ExcludedStats,
}

// @topic summary-tree-encoding
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummariesFacts {
    pub schema_version: u32,
    pub generator_version: String,
    pub repo: String,
    pub revision: Option<String>,
    pub sha12: Option<String>,
    pub pinned: bool,
    #[serde(serialize_with = "serialize_numbers")]
    pub depth: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub max_tokens: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub max_bytes: f64,
    pub root: RootSummaryFacts,
    pub modules: Vec<ModuleSummaryFacts>,
}

// @topic summary-tree-encoding
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummariesManifestSection {
    pub module: String,
    pub physical_dir: String,
    pub section_file: String,
    pub bytes: usize,
    #[serde(serialize_with = "serialize_numbers")]
    pub approx_tokens: f64,
    pub over_budget: bool,
}

// @topic summary-tree-encoding
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummariesManifest {
    pub schema_version: u32,
    pub generator_version: String,
    pub layout: SummariesLayout,
    pub repo: String,
    pub revision: Option<String>,
    pub sha12: Option<String>,
    pub pinned: bool,
    #[serde(serialize_with = "serialize_numbers")]
    pub depth: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub max_tokens: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub max_bytes: f64,
    pub section_count: usize,
    pub root_sections: usize,
    pub module_sections: usize,
    pub over_budget_count: usize,
    #[serde(serialize_with = "serialize_numbers")]
    pub max_section_tokens: f64,
    pub max_section_folder: String,
    #[serde(serialize_with = "serialize_numbers")]
    pub min_section_tokens: f64,
    pub min_section_folder: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggested_root_line: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ignore_file: Option<String>,
    pub sections: Vec<SummariesManifestSection>,
}

// @topic summary-tree-encoding
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummarySectionOutput {
    #[serde(flatten)]
    pub section: SummariesManifestSection,
    pub text: String,
}

// @topic summary-tree-encoding
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummariesAuxiliaryFile {
    pub file: String,
    pub text: String,
}

// @topic summary-tree-encoding
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummariesBundle {
    pub manifest: SummariesManifest,
    pub manifest_tsv: String,
    pub sections: Vec<SummarySectionOutput>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ignore_file: Option<SummariesAuxiliaryFile>,
}
