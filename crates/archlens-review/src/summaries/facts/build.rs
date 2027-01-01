use std::collections::{HashMap, HashSet};

use indexmap::{IndexMap, IndexSet};

use crate::summaries::model::{
    ExcludedStats, RootAreaFact, RootSummaryFacts, SUMMARIES_GENERATOR_VERSION,
    SUMMARIES_SCHEMA_VERSION, SummariesFacts, SummariesInput,
};
use archlens_core::js::utf16_slice;
use archlens_core::model::SourceNode;

use super::folder::{FolderFactsInput, build_folders};
use super::modules::{ModuleIndex, top_area};
use super::paths::{cmp_ci, is_excluded_section_path, sort_roots};
use super::ranking::build_ranking;
use super::tooling::{collect_npm_scripts_by_file, collect_root_check_commands};
use super::usage::build_usage;

// @topic summary-tree-encoding
pub fn build_summaries_facts(input: &SummariesInput) -> SummariesFacts {
    let mut roots: Vec<String> = input
        .module_roots
        .iter()
        .filter(|root| !root.is_empty())
        .cloned()
        .collect();
    sort_roots(&mut roots);
    let roots = roots.as_slice();
    let depth = input.depth;
    let max_tokens = input.max_tokens;
    let max_bytes = (max_tokens * 3.5).floor();
    let sha12 = input
        .revision
        .as_deref()
        .filter(|revision| !revision.is_empty())
        .map(|revision| utf16_slice(revision, 0, Some(12)));

    let mut prod_files: Vec<_> = input
        .files
        .iter()
        .filter(|file| !file.test && !file.generated && !is_excluded_section_path(&file.path))
        .collect();
    prod_files.sort_by(|a, b| cmp_ci(&a.path, &b.path));
    let prod_file_set: HashSet<&str> = prod_files.iter().map(|file| file.path.as_str()).collect();
    let test_files: Vec<_> = input.files.iter().filter(|file| file.test).collect();
    let test_file_set: IndexSet<&str> = test_files.iter().map(|file| file.path.as_str()).collect();
    let excluded_stats = ExcludedStats {
        test_files: test_files.len(),
        generated_files: input
            .files
            .iter()
            .filter(|file| file.generated && !file.test)
            .count(),
        config_files: input.config_files_count,
    };

    let mut modules = ModuleIndex::new(input, &prod_files, roots, depth);
    let node_by_id: HashMap<&str, &SourceNode> = input
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node))
        .collect();
    let usage = build_usage(
        input,
        &prod_file_set,
        &test_file_set,
        roots,
        depth,
        &node_by_id,
        &mut modules,
    );
    let npm_scripts_by_file = collect_npm_scripts_by_file(&input.package_jsons, &prod_file_set);
    let ranking = build_ranking(input, roots, &modules, &usage, &node_by_id);
    let module_facts = build_folders(FolderFactsInput {
        input,
        prod_files: &prod_files,
        roots,
        depth,
        modules: &modules,
        usage: &usage,
        ranking: &ranking,
        npm_scripts_by_file: &npm_scripts_by_file,
    });

    let top_areas = root_areas(&modules);
    let (package_manager, check_commands) = collect_root_check_commands(&input.package_jsons);
    let tooling_entries = tooling_entries(&modules, &npm_scripts_by_file, &check_commands);
    SummariesFacts {
        schema_version: SUMMARIES_SCHEMA_VERSION,
        generator_version: SUMMARIES_GENERATOR_VERSION.to_string(),
        repo: input.repo_name.clone(),
        revision: input.revision.clone(),
        sha12,
        pinned: input.pinned,
        depth,
        max_tokens,
        max_bytes,
        root: RootSummaryFacts {
            prod_files_count: prod_files.len(),
            total_lines: prod_files.iter().map(|file| u64::from(file.lines)).sum(),
            module_count: modules.len(),
            cross_module_edge_count: usage.cross_module_edge_count,
            top_areas,
            package_manager,
            check_commands,
            tooling_entries,
            excluded_stats,
        },
        modules: module_facts,
    }
}

fn root_areas(modules: &ModuleIndex<'_>) -> Vec<RootAreaFact> {
    let mut by_top_area: IndexMap<String, RootAreaFact> = IndexMap::new();
    for module in modules.all() {
        let area = if module.physical_dir == "." {
            ".".to_string()
        } else {
            format!("{}/", top_area(&module.physical_dir))
        };
        let total = by_top_area
            .entry(area.clone())
            .or_insert_with(|| RootAreaFact {
                area,
                modules: 0,
                files: 0,
                lines: 0,
            });
        total.modules += 1;
        total.files += module.files.len();
        total.lines += module.lines;
    }
    let mut areas: Vec<_> = by_top_area.into_values().collect();
    areas.sort_by(|a, b| b.lines.cmp(&a.lines).then_with(|| cmp_ci(&a.area, &b.area)));
    areas
}

fn tooling_entries(
    modules: &ModuleIndex<'_>,
    npm_scripts_by_file: &IndexMap<String, Vec<String>>,
    check_commands: &[String],
) -> Vec<String> {
    let check_set: HashSet<&str> = check_commands.iter().map(String::as_str).collect();
    let mut entries = Vec::new();
    let mut scripted: Vec<_> = npm_scripts_by_file.iter().collect();
    scripted.sort_by(|a, b| cmp_ci(a.0, b.0));
    for (file, names) in scripted {
        if let Some(name) = names.iter().find(|name| !check_set.contains(name.as_str())) {
            entries.push(format!("pnpm {name} -> {file}"));
        }
    }
    if let Some(root) = modules.get(".") {
        entries.extend(
            root.files
                .iter()
                .filter(|file| !npm_scripts_by_file.contains_key(&file.path))
                .map(|file| file.path.clone()),
        );
    }
    entries
}
