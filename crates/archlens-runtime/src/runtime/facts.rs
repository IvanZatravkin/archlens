//! Mirrors src/runtime/facts.ts.

use std::collections::HashMap;

use indexmap::{IndexMap, IndexSet};

use crate::runtime::validate::validate_runtime_facts;
use archlens_core::js::math_round;
use archlens_core::model::ReviewViewsData;
use archlens_core::runtime::model::{RuntimeAnalyzeInput, RuntimeCapturedGraph, RuntimeFacts};

mod aggregation;
mod samples;
mod sources;

pub use sources::{BundleUrl, SourceResolution, match_script_url, resolve_original_source};

const DEFAULT_FOLDER_DEPTH: u32 = 2;

fn round_ms(v: f64) -> f64 {
    math_round(v * 1000.0) / 1000.0
}

fn round_share(num: f64, den: f64) -> f64 {
    if den > 0.0 {
        #[expect(
            clippy::manual_clamp,
            reason = "max(0.0).min(1.0) maps NaN to 0.0, whereas clamp preserves NaN"
        )]
        let clamped = (math_round((num / den) * 10_000.0) / 10_000.0)
            .max(0.0)
            .min(1.0);
        clamped
    } else {
        0.0
    }
}

fn depth_folder_of(file: &str, depth: u32) -> String {
    let slashed = file.replace('\\', "/");
    let norm = slashed.strip_prefix("./").unwrap_or(&slashed);
    let rel = norm.strip_prefix("src/").unwrap_or(norm);
    let mut dirs: Vec<&str> = rel.split('/').collect();
    dirs.pop();
    dirs.truncate(depth as usize);
    if dirs.is_empty() {
        "(root)".to_string()
    } else {
        dirs.join("/")
    }
}

// @topic source-map-runtime
/// Default folder grouping for standalone runtime calls: strips a leading `src/` segment and
/// retains up to `depth` directory segments (or `(root)` for top-level files).
pub fn default_runtime_folder_of(file: &str, depth: Option<u32>) -> String {
    depth_folder_of(file, depth.unwrap_or(DEFAULT_FOLDER_DEPTH))
}

// @topic source-map-runtime
/// Extracts captured production files, non-type links, file hashes and source texts for either the
/// head or the base revision of a report, without touching the filesystem. `side` is `"head"` or
/// `"base"`.
pub fn build_runtime_graph_context<'a>(
    data: &ReviewViewsData,
    folder_of: Option<&'a dyn Fn(&str) -> String>,
    side: &str,
    subfolder_of: Option<&'a dyn Fn(&str) -> String>,
) -> RuntimeCapturedGraph<'a> {
    let is_base = side == "base";
    let category_by_path: HashMap<&str, &str> = data
        .artifacts
        .iter()
        .map(|a| {
            let path = match (&a.previous_path, is_base) {
                (Some(previous), true) => previous,
                _ => &a.path,
            };
            (path.as_str(), a.category.as_str())
        })
        .collect();
    let mut renames: HashMap<&str, &str> = HashMap::new();
    if !is_base {
        for f in &data.review.files {
            if let Some(previous) = f.previous_path.as_deref()
                && !previous.is_empty()
                && previous != f.path
            {
                renames.insert(previous, &f.path);
            }
        }
    }

    let mut captured_files: IndexSet<String> = IndexSet::new();
    let mut file_hashes: IndexMap<String, String> = IndexMap::new();
    for f in &data.review.files {
        let Some(info) = (if is_base { &f.before } else { &f.after }) else {
            continue;
        };
        let code =
            data.artifacts.is_empty() || category_by_path.get(info.path.as_str()) == Some(&"code");
        if !code || info.test || info.generated {
            continue;
        }
        captured_files.insert(info.path.clone());
        if !info.hash.is_empty() {
            file_hashes.insert(info.path.clone(), info.hash.clone());
        }
    }

    let node_by_id: HashMap<&str, _> = data
        .review
        .nodes
        .iter()
        .map(|n| (n.node.id.as_str(), n))
        .collect();
    let file_of = |id: &str| -> Option<&str> {
        let node = node_by_id.get(id)?;
        let sided = if is_base { &node.before } else { &node.after };
        let file = sided.as_ref().map_or(&node.node.file, |s| &s.file).as_str();
        Some(renames.get(file).copied().unwrap_or(file))
    };
    let mut file_import_links: IndexSet<String> = IndexSet::new();
    for e in &data.review.edges {
        let Some(sided) = (if is_base { &e.before } else { &e.after }) else {
            continue;
        };
        if sided.kind == "type-import" || sided.kind == "type-reference" {
            continue;
        }
        let (Some(source), Some(target)) = (file_of(&e.edge.source), file_of(&e.edge.target))
        else {
            continue;
        };
        if !captured_files.contains(source) || !captured_files.contains(target) {
            continue;
        }
        file_import_links.insert(format!("{source}\0{target}"));
        if sided.kind != "import" && sided.kind != "reexport" {
            continue;
        }
        for occurrence in sided.occurrences.iter().flatten() {
            let implementation = occurrence
                .route
                .as_ref()
                .and_then(|r| r.implementation_file.as_deref())
                .filter(|f| !f.is_empty())
                .map(|f| renames.get(f).copied().unwrap_or(f));
            if let Some(implementation) = implementation
                && captured_files.contains(implementation)
            {
                file_import_links.insert(format!("{source}\0{implementation}"));
            }
        }
    }

    let (meta, sources) = if is_base {
        (&data.review.base, &data.review.sources.base)
    } else {
        (&data.review.head, &data.review.sources.head)
    };
    RuntimeCapturedGraph {
        captured_files,
        file_import_links,
        folder_of,
        subfolder_of,
        head_revision: meta.revision.clone(),
        sources_head: Some(sources.clone()),
        file_hashes: Some(file_hashes),
    }
}

pub(super) fn folder_of(file: &str, graph: &RuntimeCapturedGraph<'_>, folder_depth: u32) -> String {
    match graph.folder_of {
        Some(resolve) => resolve(file),
        None => depth_folder_of(file, folder_depth),
    }
}

pub(super) fn subfolder_of(
    file: &str,
    graph: &RuntimeCapturedGraph<'_>,
    folder_depth: u32,
) -> String {
    match graph.subfolder_of {
        Some(resolve) => resolve(file),
        None => depth_folder_of(file, folder_depth + 1),
    }
}

pub(super) fn unit_of(
    file: &str,
    graph: &RuntimeCapturedGraph<'_>,
    folder_depth: u32,
    modules_with_subfolders: &IndexSet<String>,
) -> String {
    let module = folder_of(file, graph, folder_depth);
    let subfolder = subfolder_of(file, graph, folder_depth);
    if subfolder != module {
        subfolder
    } else if modules_with_subfolders.contains(&module) {
        format!("{module}/(files)")
    } else {
        module
    }
}

// @topic source-map-runtime
pub fn analyze_runtime_profile(input: RuntimeAnalyzeInput) -> Result<RuntimeFacts, String> {
    let folder_depth = input.folder_depth.unwrap_or(DEFAULT_FOLDER_DEPTH);
    let mut folder_import_links: IndexSet<String> = IndexSet::new();
    for key in &input.graph.file_import_links {
        if let Some((source, target)) = key.split_once('\0')
            && !source.is_empty()
        {
            let source = folder_of(source, &input.graph, folder_depth);
            let target = folder_of(target, &input.graph, folder_depth);
            folder_import_links.insert(format!("{source}\0{target}"));
        }
    }

    let samples = samples::collect_profile_samples(&input, folder_depth)?;
    let facts =
        aggregation::aggregate_runtime_facts(input, folder_depth, folder_import_links, samples);
    let value = serde_json::to_value(&facts).map_err(|error| error.to_string())?;
    validate_runtime_facts(&value)
}
