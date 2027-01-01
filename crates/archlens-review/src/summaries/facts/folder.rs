use std::collections::{HashMap, HashSet};

use indexmap::{IndexMap, IndexSet};

use crate::summaries::model::SummariesInput;
use crate::summaries::model::{
    ExtPackageFact, ModuleEdgeCountFact, ModuleSummaryFacts, SummaryExportFact, SummaryFileFact,
    TestCommandFact,
};
use archlens_core::js::path_basename;
use archlens_core::model::{FileInfo, SourceNode};

use super::exports::ExportResolver;
use super::modules::{
    ENTRY_BASENAMES, InternalModule, ModuleIndex, by_count, entry_points, top_area,
};
use super::paths::{cmp_ci, physical_dir_of, pkg_root_of};
use super::ranking::Ranking;
use super::roles::extract_file_role;
use super::tooling::infer_test_runner;
use super::usage::UsageIndex;

const MAX_DEP_SYMBOLS: usize = 4;

pub(super) struct FolderFactsInput<'a> {
    pub(super) input: &'a SummariesInput,
    pub(super) prod_files: &'a [&'a FileInfo],
    pub(super) roots: &'a [String],
    pub(super) depth: f64,
    pub(super) modules: &'a ModuleIndex<'a>,
    pub(super) usage: &'a UsageIndex<'a>,
    pub(super) ranking: &'a Ranking,
    pub(super) npm_scripts_by_file: &'a IndexMap<String, Vec<String>>,
}

pub(super) fn build_folders(inputs: FolderFactsInput<'_>) -> Vec<ModuleSummaryFacts> {
    let node_by_id: HashMap<&str, &SourceNode> = inputs
        .input
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node))
        .collect();
    let file_by_path: HashMap<&str, &FileInfo> = inputs
        .prod_files
        .iter()
        .map(|&file| (file.path.as_str(), file))
        .collect();
    let mut exported_by_file: HashMap<&str, Vec<_>> = HashMap::new();
    for module in inputs.modules.all() {
        for export in &module.exported_symbols {
            exported_by_file
                .entry(&export.file)
                .or_default()
                .push(export);
        }
    }
    let resolver = ExportResolver::new(
        &inputs.input.edges,
        &node_by_id,
        &exported_by_file,
        &file_by_path,
    );
    let mut facts = Vec::new();
    for module in inputs.modules.submodules() {
        facts.push(build_folder(
            module,
            &inputs,
            &resolver,
            &file_by_path,
            &exported_by_file,
        ));
    }
    facts
}

fn build_folder(
    module: &InternalModule<'_>,
    inputs: &FolderFactsInput<'_>,
    resolver: &ExportResolver<'_>,
    file_by_path: &HashMap<&str, &FileInfo>,
    exported_by_file: &HashMap<&str, Vec<&crate::summaries::model::ExportFact>>,
) -> ModuleSummaryFacts {
    let dir = module.physical_dir.as_str();
    let pkg_root = pkg_root_of(dir, inputs.roots);
    let allowed_roots = inputs.ranking.allowed_roots(pkg_root);
    let barrel_names: HashSet<&str> = module
        .files
        .iter()
        .filter(|file| ENTRY_BASENAMES.contains(&path_basename(&file.path).as_str()))
        .flat_map(|file| file.exports.keys().map(String::as_str))
        .collect();
    let summary_exports = summarize_exports(module, inputs, resolver, file_by_path, &barrel_names);
    let empty_packages = IndexSet::new();
    let ext_packages = inputs.ranking.ext_packages(dir).unwrap_or(&empty_packages);
    let imported = inputs.usage.imported_by_folder.get(dir);
    let reusable_helpers =
        inputs
            .ranking
            .reusable_helpers(dir, module, imported, allowed_roots, ext_packages);
    let widely_used = inputs
        .ranking
        .widely_used(top_area(dir), dir, pkg_root, allowed_roots);
    let summary_files = summarize_files(
        inputs.input,
        module,
        inputs.usage,
        inputs.npm_scripts_by_file,
        exported_by_file,
    );
    let tests = summarize_tests(module, inputs.usage, &inputs.input.package_jsons);
    let depends_on = summarize_dependencies(module);

    ModuleSummaryFacts {
        physical_dir: dir.to_string(),
        module: module.folder.to_string(),
        slug: module.slug.to_string(),
        files_count: module.files.len(),
        lines: module.lines,
        fan_in_m: module.in_pairs.len(),
        fan_in_e: module.in_pairs.values().sum(),
        fan_out_m: module.out_pairs.len(),
        fan_out_e: module.out_pairs.values().sum(),
        files: summary_files,
        entry_points: entry_points(module, inputs.npm_scripts_by_file),
        exports: summary_exports,
        depends_on,
        ext_packages: by_count(&module.ext_packages)
            .into_iter()
            .map(|(name, count)| ExtPackageFact {
                name: name.to_string(),
                count,
            })
            .collect(),
        depended_on_by: by_count(&module.in_pairs)
            .into_iter()
            .map(|(physical_dir, total)| ModuleEdgeCountFact {
                physical_dir: physical_dir.to_string(),
                total,
                symbols: None,
            })
            .collect(),
        widely_used,
        reusable_helpers,
        tests,
    }
}

fn summarize_exports(
    module: &InternalModule<'_>,
    inputs: &FolderFactsInput<'_>,
    resolver: &ExportResolver<'_>,
    file_by_path: &HashMap<&str, &FileInfo>,
    barrel_names: &HashSet<&str>,
) -> Vec<SummaryExportFact> {
    let mut ranked: Vec<(SummaryExportFact, u64)> = module
        .reexport_names
        .iter()
        .map(|&name| {
            let mut signatures = HashSet::new();
            let mut resolved: IndexMap<&str, &crate::summaries::model::ExportFact> =
                IndexMap::new();
            let mut ambiguous_or_unresolved = false;
            for file in &module.files {
                let Some(signature) = file.exports.get(name) else {
                    continue;
                };
                let Some(signature) = signature else {
                    ambiguous_or_unresolved = true;
                    continue;
                };
                signatures.insert(signature.as_str());
                match resolver.resolve_export(&file.path, name, signature) {
                    Some(found) => {
                        resolved.insert(found.id.as_str(), found);
                    }
                    None => ambiguous_or_unresolved = true,
                }
            }
            let signature = (signatures.len() == 1)
                .then(|| signatures.iter().next().copied())
                .flatten()
                .filter(|signature| !signature.is_empty());
            let declaration =
                (signature.is_some() && !ambiguous_or_unresolved && resolved.len() == 1)
                    .then(|| resolved[0]);
            let rank = match declaration {
                Some(export) => {
                    export_rank(export, name, module, inputs, file_by_path, barrel_names)
                }
                None if barrel_names.contains(name) => 35,
                None => 0,
            };
            (
                SummaryExportFact {
                    name: name.to_string(),
                    file: declaration.map(|export| export.file.clone()),
                    sig: signature.map(str::to_string),
                },
                rank,
            )
        })
        .collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| cmp_ci(&a.0.name, &b.0.name)));
    ranked.into_iter().map(|(fact, _)| fact).collect()
}

fn export_rank(
    export: &crate::summaries::model::ExportFact,
    public_name: &str,
    module: &InternalModule<'_>,
    inputs: &FolderFactsInput<'_>,
    file_by_path: &HashMap<&str, &FileInfo>,
    barrel_names: &HashSet<&str>,
) -> u64 {
    let target = inputs
        .modules
        .get(&physical_dir_of(&export.file, inputs.roots, inputs.depth))
        .and_then(|target_module| target_module.ext_call_targets.get(export.id.as_str()))
        .or_else(|| module.ext_call_targets.get(export.id.as_str()));
    let caller_score = target.map_or(0, |target| {
        (target.caller_folders.len() * 12 + target.count * 2).min(60) as u64
    });
    let barrel_score = if barrel_names.contains(public_name) {
        20
    } else {
        0
    };
    let lines = file_by_path
        .get(export.file.as_str())
        .map_or(0, |file| file.lines);
    let size_score = u64::from(lines / 25).min(14);
    let runtime =
        (export.kind == "function" || export.kind == "class" || export.callable) && !export.is_type;
    let tier_score = if runtime {
        200
    } else if !export.is_type {
        100
    } else {
        0
    };
    tier_score + caller_score + barrel_score + size_score
}

fn summarize_files(
    input: &SummariesInput,
    module: &InternalModule<'_>,
    usage: &UsageIndex<'_>,
    npm_scripts_by_file: &IndexMap<String, Vec<String>>,
    exported_by_file: &HashMap<&str, Vec<&crate::summaries::model::ExportFact>>,
) -> Vec<SummaryFileFact> {
    let mut ext_callers_by_file: HashMap<&str, HashSet<&str>> = HashMap::new();
    for target in module.ext_call_targets.values() {
        ext_callers_by_file
            .entry(&target.node.file)
            .or_default()
            .extend(target.caller_folders.iter().map(String::as_str));
    }
    let file_score = |file: &FileInfo| -> u64 {
        let path = file.path.as_str();
        let export_count = file.exports.len();
        let is_entry = npm_scripts_by_file.contains_key(path)
            || (ENTRY_BASENAMES.contains(&path_basename(path).as_str()) && export_count > 0);
        let ext_callers = ext_callers_by_file.get(path).map_or(0, HashSet::len);
        let ext_importers = usage.ext_file_importers.get(path).map_or(0, HashSet::len);
        let users = usage.all_file_users.get(path).map_or(0, HashSet::len);
        (ext_callers * 8
            + ext_importers * 4
            + if is_entry { 6 } else { 0 }
            + users.min(8) * 2
            + export_count.min(12)
            + (file.lines / 30).min(10) as usize) as u64
    };
    let mut ordered_files = module.files.clone();
    ordered_files.sort_by(|a, b| {
        file_score(b)
            .cmp(&file_score(a))
            .then_with(|| b.lines.cmp(&a.lines))
            .then_with(|| cmp_ci(&a.path, &b.path))
    });
    ordered_files
        .into_iter()
        .map(|file| {
            let local = exported_by_file.get(file.path.as_str()).map(Vec::as_slice);
            let sole_export_line = match local {
                Some([only]) if file.exports.len() == 1 => Some(only.line),
                _ => None,
            };
            let source = input
                .sources
                .as_ref()
                .and_then(|sources| sources.get(&file.path));
            SummaryFileFact {
                file: file.path.clone(),
                lines: file.lines,
                role: extract_file_role(source.map(String::as_str), sole_export_line),
            }
        })
        .collect()
}

fn summarize_tests(
    module: &InternalModule<'_>,
    usage: &UsageIndex<'_>,
    package_jsons: &IndexMap<String, String>,
) -> Vec<TestCommandFact> {
    let own_prefix = format!("{}/", module.physical_dir);
    let mut tests: Vec<&str> = usage
        .tests_by_mod
        .get(&module.physical_dir)
        .into_iter()
        .flatten()
        .copied()
        .collect();
    tests.sort_by(|a, b| {
        (!a.starts_with(&own_prefix))
            .cmp(&!b.starts_with(&own_prefix))
            .then_with(|| cmp_ci(a, b))
    });
    tests
        .into_iter()
        .map(|file| TestCommandFact {
            file: file.to_string(),
            command: infer_test_runner(file, package_jsons),
            own: file.starts_with(&own_prefix),
        })
        .collect()
}

fn summarize_dependencies(module: &InternalModule<'_>) -> Vec<ModuleEdgeCountFact> {
    by_count(&module.out_pairs)
        .into_iter()
        .map(|(physical_dir, total)| {
            let mut symbols: Vec<&str> = match module.out_pair_symbols.get(physical_dir) {
                Some(names) if !names.is_empty() => names.iter().copied().collect(),
                _ => module
                    .out_pair_import_names
                    .get(physical_dir)
                    .into_iter()
                    .flatten()
                    .map(String::as_str)
                    .collect(),
            };
            symbols.sort_by(|a, b| cmp_ci(a, b));
            ModuleEdgeCountFact {
                physical_dir: physical_dir.to_string(),
                total,
                symbols: (1..=MAX_DEP_SYMBOLS)
                    .contains(&symbols.len())
                    .then(|| symbols.into_iter().map(str::to_string).collect()),
            }
        })
        .collect()
}
