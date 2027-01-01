use indexmap::IndexMap;

use crate::summaries::model::*;
use archlens_core::model::{Analysis, Edge, FileInfo, ReviewViewsData, SourceNode};
use archlens_core::util::{is_config, is_declaration, is_source};

use super::paths::{discover_roots, extract_package_jsons, is_revision};

// @topic summary-tree-encoding
#[derive(Clone, Debug, Default)]
pub struct FromAnalysisOptions {
    pub repo_name: String,
    pub config_files_count: Option<usize>,
    pub module_roots: Option<Vec<String>>,
    pub depth: Option<f64>,
    pub max_tokens: Option<f64>,
}

fn is_summarized_source(path: &str) -> bool {
    is_source(path) && !is_declaration(path)
}

// @topic summary-tree-encoding
/// Keeps the order of the analysis' nodes and edges, which decides ties in the facts.
pub fn from_analysis(
    analysis: &Analysis,
    files: &IndexMap<String, String>,
    opts: FromAnalysisOptions,
) -> SummariesInput {
    let revision = analysis.revision.clone();
    let pinned = revision.as_deref().is_some_and(is_revision);
    let package_jsons = extract_package_jsons(files);
    SummariesInput {
        repo_name: opts.repo_name,
        revision,
        pinned,
        depth: opts.depth.unwrap_or(DEFAULT_SUMMARY_DEPTH),
        max_tokens: opts.max_tokens.unwrap_or(DEFAULT_SUMMARY_MAX_TOKENS),
        nodes: analysis.nodes.clone(),
        edges: analysis.edges.clone(),
        files: analysis
            .files
            .iter()
            .filter(|f| is_summarized_source(&f.path))
            .cloned()
            .collect(),
        config_files_count: opts.config_files_count.unwrap_or(package_jsons.len()),
        module_roots: opts
            .module_roots
            .unwrap_or_else(|| discover_roots(&package_jsons)),
        package_jsons,
        sources: Some(files.clone()),
        has_decl_ext_packages: true,
    }
}

// @topic summary-tree-encoding
#[derive(Clone, Debug, Default)]
pub struct FromReviewOptions {
    pub repo_name: Option<String>,
    pub depth: Option<f64>,
    pub max_tokens: Option<f64>,
}

// @topic summary-tree-encoding
pub fn from_review(data: &ReviewViewsData, opts: FromReviewOptions) -> SummariesInput {
    let review = &data.review;
    let revision = review.head.revision.clone().filter(|r| is_revision(r));
    let pinned = revision.is_some();

    let head_nodes: Vec<SourceNode> = review
        .nodes
        .iter()
        .filter_map(|n| match &n.after {
            Some(after) => Some(after.clone()),
            None => (n.status != "removed").then(|| n.node.clone()),
        })
        .collect();
    let head_edges: Vec<Edge> = review
        .edges
        .iter()
        .filter_map(|e| match &e.after {
            Some(after) => Some(after.clone()),
            None => (e.status != "removed").then(|| e.edge.clone()),
        })
        .collect();
    let head_files: Vec<FileInfo> = review
        .files
        .iter()
        .filter_map(|f| {
            f.after
                .as_ref()
                .or_else(|| f.before.as_ref().filter(|_| f.status != "removed"))
        })
        .filter(|f| is_summarized_source(&f.path))
        .cloned()
        .collect();

    let head_sources = &review.sources.head;
    let package_jsons = extract_package_jsons(head_sources);
    let config_files_count = data
        .artifacts
        .iter()
        .filter(|a| {
            a.after
                .as_ref()
                .is_some_and(|after| after.availability == "embedded")
                && is_config(&a.path)
        })
        .count();
    let module_roots = discover_roots(&package_jsons);
    let has_decl_ext_packages = head_nodes
        .iter()
        .any(|n| n.exported && n.kind != "file" && n.external_packages.is_some());

    SummariesInput {
        repo_name: opts.repo_name.unwrap_or_else(|| data.title.clone()),
        revision,
        pinned,
        depth: opts.depth.unwrap_or(DEFAULT_SUMMARY_DEPTH),
        max_tokens: opts.max_tokens.unwrap_or(DEFAULT_SUMMARY_MAX_TOKENS),
        nodes: head_nodes,
        edges: head_edges,
        files: head_files,
        package_jsons,
        sources: Some(head_sources.clone()),
        config_files_count,
        module_roots,
        has_decl_ext_packages,
    }
}
