use std::collections::{HashMap, HashSet};

use indexmap::{IndexMap, IndexSet};

use crate::summaries::model::SummariesInput;
use archlens_core::model::{Edge, SourceNode};

use super::modules::{ModuleIndex, is_import_kind};
use super::paths::{
    BUILD_DIR_RE, NON_RUNNABLE_TEST_PATH_RE, RUNNABLE_TEST_FILE_RE, SCRIPT_EXTENSION_RE,
    matches_ignoring_case, physical_dir_of,
};
use super::workspace::extract_imported_symbols;

pub(super) struct SymbolReuseRecord<'a> {
    pub(super) node: &'a SourceNode,
    pub(super) physical_dir: String,
    pub(super) folders: IndexSet<String>,
    pub(super) files: HashSet<&'a str>,
    pub(super) sites: usize,
}

pub(super) struct UsageIndex<'a> {
    pub(super) file_callers: HashMap<&'a str, HashSet<&'a str>>,
    pub(super) folder_callers: HashMap<&'a str, IndexSet<String>>,
    pub(super) ext_file_importers: HashMap<&'a str, HashSet<String>>,
    pub(super) all_file_users: HashMap<&'a str, HashSet<&'a str>>,
    pub(super) imported_by_folder: HashMap<String, HashSet<&'a str>>,
    pub(super) file_ext_packages: HashMap<&'a str, HashSet<&'a str>>,
    pub(super) symbol_reuse: IndexMap<&'a str, SymbolReuseRecord<'a>>,
    pub(super) tests_by_mod: HashMap<String, HashSet<&'a str>>,
    pub(super) cross_module_edge_count: usize,
}

struct UsageBuilder<'a, 'n, 'm> {
    prod_file_set: &'n HashSet<&'a str>,
    test_file_set: &'n IndexSet<&'a str>,
    roots: &'n [String],
    depth: f64,
    node_by_id: &'n HashMap<&'a str, &'a SourceNode>,
    modules: &'m mut ModuleIndex<'a>,
    file_callers: HashMap<&'a str, HashSet<&'a str>>,
    folder_callers: HashMap<&'a str, IndexSet<String>>,
    ext_file_importers: HashMap<&'a str, HashSet<String>>,
    all_file_users: HashMap<&'a str, HashSet<&'a str>>,
    imported_by_folder: HashMap<String, HashSet<&'a str>>,
    file_ext_packages: HashMap<&'a str, HashSet<&'a str>>,
    symbol_reuse: IndexMap<&'a str, SymbolReuseRecord<'a>>,
    tests_by_mod: HashMap<String, HashSet<&'a str>>,
    cross_module_edge_count: usize,
}

impl<'a, 'n, 'm> UsageBuilder<'a, 'n, 'm> {
    fn physical_dir(&self, file: &str) -> String {
        physical_dir_of(file, self.roots, self.depth)
    }

    fn add_test(&mut self, dir: String, test_file: &'a str) {
        if matches_ignoring_case(&NON_RUNNABLE_TEST_PATH_RE, test_file)
            && !matches_ignoring_case(&RUNNABLE_TEST_FILE_RE, test_file)
        {
            return;
        }
        if dir != "." && !dir.is_empty() && self.modules.contains(&dir) {
            self.tests_by_mod.entry(dir).or_default().insert(test_file);
        }
    }

    fn process_test_edge(&mut self, source_file: &'a str, target: &SourceNode) {
        let target_file = target.file.as_str();
        if self.prod_file_set.contains(target_file) {
            self.add_test(self.physical_dir(target_file), source_file);
        } else if target.kind == "unresolved" {
            for candidate in target.import_candidates.iter().flatten() {
                let in_src = BUILD_DIR_RE.replace(candidate, "${1}src/");
                let as_src = SCRIPT_EXTENSION_RE.replace(&in_src, ".ts");
                let matched = ["", ".ts", ".tsx", "x", "/index.ts", "/index.tsx"]
                    .iter()
                    .map(|suffix| format!("{as_src}{suffix}"))
                    .find(|path| self.prod_file_set.contains(path.as_str()));
                if let Some(matched) = matched {
                    self.add_test(self.physical_dir(&matched), source_file);
                }
            }
        }
    }

    fn process_production_edge(
        &mut self,
        edge: &'a Edge,
        source: &'a SourceNode,
        target: &'a SourceNode,
    ) {
        let source_file = source.file.as_str();
        let target_file = target.file.as_str();
        let source_dir = self.physical_dir(source_file);
        let weight = edge.evidence.len().max(1);

        if target.kind == "package" {
            let package = target.package_name.as_deref().unwrap_or(&target.name);
            self.modules.add_package(&source_dir, package, weight);
            self.file_ext_packages
                .entry(source_file)
                .or_default()
                .insert(package);
            return;
        }
        if !self.prod_file_set.contains(target_file) {
            return;
        }

        let target_dir = self.physical_dir(target_file);
        let cross_target = source_dir != target_dir && self.modules.contains(&target_dir);
        if cross_target {
            self.cross_module_edge_count += weight;
            self.ext_file_importers
                .entry(target_file)
                .or_default()
                .insert(source_dir.clone());
            let symbol =
                (target.kind != "file" && target.kind != "property" && !target.name.is_empty())
                    .then_some(target.name.as_str());
            let imported = if symbol.is_none() && is_import_kind(&edge.kind) {
                edge.occurrences
                    .iter()
                    .flatten()
                    .flat_map(|occurrence| extract_imported_symbols(&occurrence.text))
                    .collect()
            } else {
                Vec::new()
            };
            self.modules
                .add_cross_edge(&source_dir, &target_dir, weight, symbol, imported);
        }
        if source_file != target_file {
            self.all_file_users
                .entry(target_file)
                .or_default()
                .insert(source_file);
        }
        if is_import_kind(&edge.kind) || target.kind == "file" {
            return;
        }

        let target_id = target.id.as_str();
        self.imported_by_folder
            .entry(source_dir.clone())
            .or_default()
            .insert(target_id);
        if cross_target {
            self.modules
                .add_ext_call_target(&target_dir, target_id, target, &source_dir, weight);
        }
        if !target.exported || source_file == target_file {
            return;
        }

        self.file_callers
            .entry(target_id)
            .or_default()
            .insert(source_file);
        self.folder_callers
            .entry(target_id)
            .or_default()
            .insert(source_dir.clone());
        let record = self
            .symbol_reuse
            .entry(target_id)
            .or_insert_with(|| SymbolReuseRecord {
                node: target,
                physical_dir: target_dir,
                folders: IndexSet::new(),
                files: HashSet::new(),
                sites: 0,
            });
        record.folders.insert(source_dir);
        record.files.insert(source_file);
        record.sites += edge.evidence.len();
    }

    fn process_edge(&mut self, edge: &'a Edge) {
        let (Some(&source), Some(&target)) = (
            self.node_by_id.get(edge.source.as_str()),
            self.node_by_id.get(edge.target.as_str()),
        ) else {
            return;
        };
        let source_file = source.file.as_str();
        if self.test_file_set.contains(source_file) {
            self.process_test_edge(source_file, target);
        } else if self.prod_file_set.contains(source_file) {
            self.process_production_edge(edge, source, target);
        }
    }

    fn finish(self) -> UsageIndex<'a> {
        UsageIndex {
            file_callers: self.file_callers,
            folder_callers: self.folder_callers,
            ext_file_importers: self.ext_file_importers,
            all_file_users: self.all_file_users,
            imported_by_folder: self.imported_by_folder,
            file_ext_packages: self.file_ext_packages,
            symbol_reuse: self.symbol_reuse,
            tests_by_mod: self.tests_by_mod,
            cross_module_edge_count: self.cross_module_edge_count,
        }
    }
}

pub(super) fn build_usage<'a>(
    input: &'a SummariesInput,
    prod_file_set: &HashSet<&'a str>,
    test_file_set: &IndexSet<&'a str>,
    roots: &[String],
    depth: f64,
    node_by_id: &HashMap<&'a str, &'a SourceNode>,
    modules: &mut ModuleIndex<'a>,
) -> UsageIndex<'a> {
    let mut builder = UsageBuilder {
        prod_file_set,
        test_file_set,
        roots,
        depth,
        node_by_id,
        modules,
        file_callers: HashMap::new(),
        folder_callers: HashMap::new(),
        ext_file_importers: HashMap::new(),
        all_file_users: HashMap::new(),
        imported_by_folder: HashMap::new(),
        file_ext_packages: HashMap::new(),
        symbol_reuse: IndexMap::new(),
        tests_by_mod: HashMap::new(),
        cross_module_edge_count: 0,
    };
    for &test_file in test_file_set {
        let dir = physical_dir_of(test_file, roots, depth);
        builder.add_test(dir, test_file);
    }
    for edge in &input.edges {
        builder.process_edge(edge);
    }
    builder.finish()
}
