use std::collections::{HashMap, HashSet};

use indexmap::IndexSet;

use crate::summaries::model::{ExportFact, ReusableHelperFact, SummariesInput, WidelyUsedFact};
use archlens_core::js::{js_cmp, math_log, math_log1p};
use archlens_core::model::SourceNode;

use super::modules::{InternalModule, ModuleIndex, is_type_kind, top_area};
use super::paths::{TEST_PATH_RE, cmp_ci, is_within, jaccard, matches_ignoring_case, pkg_root_of};
use super::usage::{SymbolReuseRecord, UsageIndex};
use super::workspace::build_workspace_deps;

const TOP_K_EXCLUDE: usize = 10;
const MAX_WIDELY_USED: usize = 10;
const MAX_PER_SRC_FOLDER: usize = 2;
const MAX_REUSE_POOL: usize = 10;

struct Candidate {
    ex: ExportFact,
    src_dir: String,
    src_pkg_root: String,
    file_callers: usize,
    caller_dirs: Option<IndexSet<String>>,
    ext_pkgs: Vec<String>,
}

struct ScoredHelper {
    fact: ReusableHelperFact,
    src_dir: String,
    file_callers: usize,
}

struct RankedSymbol {
    name: String,
    physical_dir: String,
    file: String,
    pkg_root: String,
    folders: Vec<String>,
}

pub(super) struct Ranking {
    global_ranked: Vec<RankedSymbol>,
    area_anchor_dir: HashMap<String, String>,
    mod_exts: HashMap<String, IndexSet<String>>,
    ext_idf_weight: HashMap<String, f64>,
    allowed_roots_by_pkg: HashMap<String, HashSet<String>>,
    all_candidates: Vec<Candidate>,
}

pub(super) fn build_ranking(
    input: &SummariesInput,
    roots: &[String],
    modules: &ModuleIndex<'_>,
    usage: &UsageIndex<'_>,
    node_by_id: &HashMap<&str, &SourceNode>,
) -> Ranking {
    let (top_k, global_ranked) = rank_global_symbols(usage, roots);
    let sub_modules = modules.submodules();
    let area_anchor_dir = build_area_anchors(&sub_modules);
    let (mod_exts, ext_idf_weight) = build_package_metrics(&sub_modules);
    let allowed_roots_by_pkg = build_allowed_roots(input, roots);
    let all_candidates = build_candidates(input, roots, &sub_modules, &top_k, usage, node_by_id);
    Ranking {
        global_ranked,
        area_anchor_dir,
        mod_exts,
        ext_idf_weight,
        allowed_roots_by_pkg,
        all_candidates,
    }
}

fn rank_global_symbols(
    usage: &UsageIndex<'_>,
    roots: &[String],
) -> (HashSet<String>, Vec<RankedSymbol>) {
    let mut records: Vec<&SymbolReuseRecord<'_>> = usage
        .symbol_reuse
        .values()
        .filter(|record| {
            let node = record.node;
            !matches_ignoring_case(&TEST_PATH_RE, &node.file)
                && node.type_only != Some(true)
                && !is_type_kind(&node.kind)
                && (node.kind == "function" || node.kind == "class" || node.callable == Some(true))
        })
        .collect();
    records.sort_by(|a, b| {
        b.folders
            .len()
            .cmp(&a.folders.len())
            .then_with(|| b.files.len().cmp(&a.files.len()))
            .then_with(|| b.sites.cmp(&a.sites))
            .then_with(|| cmp_ci(&a.node.name, &b.node.name))
            .then_with(|| cmp_ci(&a.node.id, &b.node.id))
    });
    let top_k = records
        .iter()
        .take(TOP_K_EXCLUDE)
        .map(|record| record.node.id.clone())
        .collect();
    let ranked = records
        .into_iter()
        .map(|record| RankedSymbol {
            name: record.node.name.clone(),
            physical_dir: record.physical_dir.clone(),
            file: record.node.file.clone(),
            pkg_root: pkg_root_of(&record.node.file, roots).to_string(),
            folders: record.folders.iter().cloned().collect(),
        })
        .collect();
    (top_k, ranked)
}

fn build_area_anchors(modules: &[&InternalModule<'_>]) -> HashMap<String, String> {
    let mut modules_by_top_area: HashMap<&str, Vec<&str>> = HashMap::new();
    for module in modules {
        modules_by_top_area
            .entry(top_area(&module.physical_dir))
            .or_default()
            .push(&module.physical_dir);
    }
    let mut anchors = HashMap::new();
    for (&top, dirs) in &modules_by_top_area {
        if dirs.len() < 2 {
            continue;
        }
        let anchor = dirs
            .iter()
            .copied()
            .filter(|candidate| dirs.iter().any(|dir| is_within(dir, candidate)))
            .min_by(|a, b| {
                a.split('/')
                    .count()
                    .cmp(&b.split('/').count())
                    .then_with(|| cmp_ci(a, b))
            });
        if let Some(anchor) = anchor {
            anchors.insert(top.to_string(), anchor.to_string());
        }
    }
    anchors
}

fn build_package_metrics(
    modules: &[&InternalModule<'_>],
) -> (HashMap<String, IndexSet<String>>, HashMap<String, f64>) {
    let mod_exts: HashMap<String, IndexSet<String>> = modules
        .iter()
        .map(|module| {
            (
                module.physical_dir.to_string(),
                module
                    .ext_packages
                    .keys()
                    .map(|package| (*package).to_string())
                    .collect(),
            )
        })
        .collect();
    let mut ext_df: HashMap<&str, usize> = HashMap::new();
    for packages in mod_exts.values() {
        for package in packages {
            *ext_df.entry(package).or_default() += 1;
        }
    }
    let ext_idf_weight = ext_df
        .iter()
        .map(|(&package, &df)| {
            let ratio = (modules.len() + 1) as f64 / (df as f64 + 0.5);
            (package.to_string(), math_log(ratio))
        })
        .collect();
    (mod_exts, ext_idf_weight)
}

fn build_allowed_roots(
    input: &SummariesInput,
    roots: &[String],
) -> HashMap<String, HashSet<String>> {
    build_workspace_deps(&input.package_jsons, roots)
        .into_iter()
        .map(|(root, allowed)| {
            (
                root.to_string(),
                allowed.into_iter().map(str::to_string).collect(),
            )
        })
        .collect()
}

fn build_candidates(
    input: &SummariesInput,
    roots: &[String],
    modules: &[&InternalModule<'_>],
    top_k: &HashSet<String>,
    usage: &UsageIndex<'_>,
    node_by_id: &HashMap<&str, &SourceNode>,
) -> Vec<Candidate> {
    let mut candidates = Vec::new();
    for module in modules {
        for export in &module.exported_symbols {
            let node = node_by_id.get(export.id.as_str());
            if node.is_some_and(|node| node.type_only == Some(true))
                || is_type_kind(&export.kind)
                || (!export.callable && export.kind != "function" && export.kind != "class")
                || top_k.contains(&export.id)
            {
                continue;
            }
            let ext_pkgs = if input.has_decl_ext_packages {
                node.and_then(|node| node.external_packages.as_ref())
                    .cloned()
                    .unwrap_or_default()
            } else {
                let mut packages: Vec<String> = usage
                    .file_ext_packages
                    .get(export.file.as_str())
                    .into_iter()
                    .flatten()
                    .map(|package| (*package).to_string())
                    .collect();
                packages.sort_by(|a, b| js_cmp(a, b));
                packages
            };
            candidates.push(Candidate {
                ex: export.clone(),
                src_dir: module.physical_dir.to_string(),
                src_pkg_root: pkg_root_of(&export.file, roots).to_string(),
                file_callers: usage
                    .file_callers
                    .get(export.id.as_str())
                    .map_or(0, HashSet::len),
                caller_dirs: usage.folder_callers.get(export.id.as_str()).cloned(),
                ext_pkgs,
            });
        }
    }
    candidates
}

impl Ranking {
    pub(super) fn allowed_roots(&self, pkg_root: &str) -> Option<&HashSet<String>> {
        self.allowed_roots_by_pkg.get(pkg_root)
    }

    pub(super) fn is_area_anchor(&self, area: &str, dir: &str) -> bool {
        self.area_anchor_dir
            .get(area)
            .is_some_and(|anchor| anchor == dir)
    }

    pub(super) fn ext_packages(&self, dir: &str) -> Option<&IndexSet<String>> {
        self.mod_exts.get(dir)
    }

    pub(super) fn ext_similarity(&self, left: &str, right: &str) -> f64 {
        if left == right {
            return 0.0;
        }
        match (self.mod_exts.get(left), self.mod_exts.get(right)) {
            (Some(a), Some(b)) => jaccard(a, b),
            _ => 0.0,
        }
    }

    pub(super) fn widely_used(
        &self,
        area: &str,
        dir: &str,
        pkg_root: &str,
        allowed_roots: Option<&HashSet<String>>,
    ) -> Vec<WidelyUsedFact> {
        if !self.is_area_anchor(area, dir) {
            return Vec::new();
        }
        self.global_ranked
            .iter()
            .filter(|record| {
                if !pkg_root.is_empty()
                    && allowed_roots.is_some_and(|allowed| !allowed.contains(&record.pkg_root))
                {
                    return false;
                }
                top_area(&record.physical_dir) == area
                    || record.folders.iter().any(|folder| top_area(folder) == area)
            })
            .take(MAX_WIDELY_USED)
            .map(|record| WidelyUsedFact {
                name: record.name.clone(),
                physical_dir: record.physical_dir.clone(),
                file: Some(record.file.clone()),
            })
            .collect()
    }

    pub(super) fn reusable_helpers(
        &self,
        dir: &str,
        module: &InternalModule<'_>,
        imported: Option<&HashSet<&str>>,
        allowed_roots: Option<&HashSet<String>>,
        exts: &IndexSet<String>,
    ) -> Vec<ReusableHelperFact> {
        // Folded from +0.0: an empty float `sum` is -0.0.
        let ext_idf_sum = exts.iter().fold(0.0, |sum, package| {
            sum + self.ext_idf_weight.get(package).copied().unwrap_or(1.0)
        });
        let mut scored = Vec::new();
        for candidate in &self.all_candidates {
            let ex = &candidate.ex;
            if candidate.src_dir == dir
                || imported.is_some_and(|ids| ids.contains(ex.id.as_str()))
                || matches_ignoring_case(&TEST_PATH_RE, &ex.file)
                || !module.out_pairs.contains_key(&candidate.src_dir)
                || allowed_roots.is_some_and(|roots| !roots.contains(&candidate.src_pkg_root))
            {
                continue;
            }
            let shared: Vec<&str> = candidate
                .ext_pkgs
                .iter()
                .map(String::as_str)
                .filter(|package| exts.contains(*package))
                .collect();
            if shared.is_empty() {
                continue;
            }

            let mut affine_callers = 0.0;
            for caller in candidate.caller_dirs.iter().flatten() {
                let similarity = self.ext_similarity(dir, caller);
                if similarity > 0.0 {
                    affine_callers += similarity;
                } else if caller == &candidate.src_dir {
                    affine_callers += 0.25;
                }
            }
            let source_similarity = self.ext_similarity(dir, &candidate.src_dir);
            let idf_overlap = shared.iter().fold(0.0, |sum, package| {
                sum + self.ext_idf_weight.get(*package).copied().unwrap_or(1.0)
            }) / f64::max(1.0, ext_idf_sum);
            let score = (0.5 + affine_callers + math_log1p(candidate.file_callers as f64) * 0.5)
                * (0.4 * source_similarity + 0.6 * idf_overlap);
            if score > 0.0 {
                scored.push(ScoredHelper {
                    fact: ReusableHelperFact {
                        name: ex.name.clone(),
                        sig: ex.sig.clone(),
                        kind: ex.kind.clone(),
                        file: ex.file.clone(),
                        line: ex.line,
                        score,
                    },
                    src_dir: candidate.src_dir.clone(),
                    file_callers: candidate.file_callers,
                });
            }
        }
        scored.sort_by(|a, b| {
            b.fact
                .score
                .total_cmp(&a.fact.score)
                .then_with(|| b.file_callers.cmp(&a.file_callers))
                .then_with(|| cmp_ci(&a.fact.name, &b.fact.name))
                .then_with(|| cmp_ci(&a.fact.file, &b.fact.file))
        });

        let mut reusable_helpers = Vec::new();
        let mut seen_names = HashSet::new();
        let mut count_by_source: HashMap<String, usize> = HashMap::new();
        for helper in scored {
            if seen_names.contains(&helper.fact.name) {
                continue;
            }
            let count = count_by_source.entry(helper.src_dir).or_default();
            if *count >= MAX_PER_SRC_FOLDER {
                continue;
            }
            *count += 1;
            seen_names.insert(helper.fact.name.clone());
            reusable_helpers.push(helper.fact);
            if reusable_helpers.len() >= MAX_REUSE_POOL {
                break;
            }
        }
        reusable_helpers
    }
}
