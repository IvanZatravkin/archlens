use std::collections::{HashMap, HashSet};

use indexmap::{IndexMap, IndexSet};

use crate::summaries::model::{EntryPointFact, ExportFact, SummariesInput};
use archlens_core::js::path_basename;
use archlens_core::model::{FileDelta, FileInfo, SourceNode};
use archlens_core::workspace::folders::{FolderInput, FolderResolver};

use super::paths::{SLUG_EDGE_RE, SLUG_SEPARATOR_RE, cmp_ci, physical_dir_of, short_path_in_dir};

pub(super) const ENTRY_BASENAMES: [&str; 6] = [
    "index.ts",
    "index.tsx",
    "index.js",
    "index.jsx",
    "main.ts",
    "main.tsx",
];

fn build_slugs(physical_dirs: &[&str]) -> HashMap<String, String> {
    let mut used: HashSet<String> = ["_root", "manifest"].map(str::to_string).into();
    let mut slugs = HashMap::new();
    let mut sorted = physical_dirs.to_vec();
    sorted.sort_by(|a, b| cmp_ci(a, b));
    for dir in sorted {
        if dir == "." {
            continue;
        }
        let separated = SLUG_SEPARATOR_RE.replace_all(dir, "__");
        let trimmed = SLUG_EDGE_RE.replace_all(separated.trim_start_matches('.'), "");
        let base = if trimmed.is_empty() {
            "module"
        } else {
            &trimmed
        };
        let mut candidate = base.to_string();
        let mut n = 2;
        while used.contains(&candidate) {
            candidate = format!("{base}__{n}");
            n += 1;
        }
        used.insert(candidate.clone());
        slugs.insert(dir.to_string(), candidate);
    }
    slugs
}

pub(super) struct ExtCallTarget<'a> {
    pub(super) node: &'a SourceNode,
    pub(super) caller_folders: HashSet<String>,
    pub(super) count: usize,
}

pub(super) struct InternalModule<'a> {
    pub(super) physical_dir: String,
    pub(super) folder: String,
    pub(super) slug: String,
    pub(super) files: Vec<&'a FileInfo>,
    pub(super) lines: u64,
    pub(super) exported_symbols: Vec<ExportFact>,
    pub(super) reexport_names: IndexSet<&'a str>,
    pub(super) out_pairs: IndexMap<String, usize>,
    pub(super) out_pair_symbols: HashMap<String, HashSet<&'a str>>,
    pub(super) out_pair_import_names: HashMap<String, HashSet<String>>,
    pub(super) in_pairs: IndexMap<String, usize>,
    pub(super) ext_packages: IndexMap<&'a str, usize>,
    pub(super) ext_call_targets: IndexMap<&'a str, ExtCallTarget<'a>>,
}

pub(super) fn is_type_kind(kind: &str) -> bool {
    matches!(kind, "interface" | "type" | "enum")
}

pub(super) fn is_import_kind(kind: &str) -> bool {
    matches!(kind, "import" | "type-import" | "reexport")
}

pub(super) fn top_area(physical_dir: &str) -> &str {
    physical_dir.split('/').next().unwrap_or("")
}

/// Module pairs, largest count first.
pub(super) fn by_count<K: AsRef<str>>(pairs: &IndexMap<K, usize>) -> Vec<(&str, usize)> {
    let mut out: Vec<(&str, usize)> = pairs.iter().map(|(k, &v)| (k.as_ref(), v)).collect();
    out.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| cmp_ci(a.0, b.0)));
    out
}

pub(super) fn entry_points(
    m: &InternalModule,
    npm_scripts_by_file: &IndexMap<String, Vec<String>>,
) -> Vec<EntryPointFact> {
    let mut entries = Vec::new();
    // `files` is already in path order.
    for f in &m.files {
        let tag = npm_scripts_by_file
            .get(&f.path)
            .and_then(|names| names.first());
        if let Some(script) = tag {
            entries.push(EntryPointFact {
                label: format!(
                    "pnpm {script} -> {}",
                    short_path_in_dir(&f.path, &m.physical_dir)
                ),
                file: f.path.clone(),
                reason: "CLI".to_string(),
            });
        } else if ENTRY_BASENAMES.contains(&path_basename(&f.path).as_str())
            && !f.exports.is_empty()
        {
            entries.push(EntryPointFact {
                label: short_path_in_dir(&f.path, &m.physical_dir),
                file: f.path.clone(),
                reason: format!("barrel, {}ex", f.exports.len()),
            });
        }
    }
    let mut targets: Vec<&ExtCallTarget> = m.ext_call_targets.values().collect();
    targets.sort_by(|a, b| {
        b.caller_folders
            .len()
            .cmp(&a.caller_folders.len())
            .then_with(|| b.count.cmp(&a.count))
            .then_with(|| cmp_ci(&a.node.qualified_name, &b.node.qualified_name))
    });
    for target in targets.into_iter().take(4) {
        entries.push(EntryPointFact {
            label: format!(
                "{} @ {}:{}",
                target.node.qualified_name,
                short_path_in_dir(&target.node.file, &m.physical_dir),
                target.node.location.line
            ),
            file: target.node.file.clone(),
            reason: format!("{}m/{}e", target.caller_folders.len(), target.count),
        });
    }
    if entries.is_empty() {
        let mut largest = m.files.clone();
        largest.sort_by(|a, b| b.lines.cmp(&a.lines).then_with(|| cmp_ci(&a.path, &b.path)));
        for f in largest.into_iter().take(2) {
            entries.push(EntryPointFact {
                label: short_path_in_dir(&f.path, &m.physical_dir),
                file: f.path.clone(),
                reason: if m.in_pairs.is_empty() {
                    "0-in"
                } else {
                    "file"
                }
                .to_string(),
            });
        }
    }
    entries
}

/// These files as a report would list them, which is what their folder labels come from.
fn folder_listing(files: &[&FileInfo]) -> Vec<FileDelta> {
    files
        .iter()
        .map(|&f| FileDelta {
            path: f.path.clone(),
            previous_path: None,
            status: "unchanged".to_string(),
            formatting_only: false,
            before: None,
            after: Some(f.clone()),
            changed_exports: Vec::new(),
        })
        .collect()
}

pub(super) struct ModuleIndex<'a> {
    modules: IndexMap<String, InternalModule<'a>>,
}

impl<'a> ModuleIndex<'a> {
    pub(super) fn new(
        input: &'a SummariesInput,
        prod_files: &[&'a FileInfo],
        roots: &[String],
        depth: f64,
    ) -> Self {
        let listing = folder_listing(prod_files);
        let folders = FolderResolver::new(FolderInput {
            module_roots: roots,
            files: &listing,
            ..FolderInput::default()
        });
        let prod_file_set: HashSet<&str> = prod_files.iter().map(|f| f.path.as_str()).collect();
        let phys = |file: &str| physical_dir_of(file, roots, depth);
        let phys_dirs: IndexSet<String> = prod_files.iter().map(|f| phys(&f.path)).collect();
        let slug_map = build_slugs(&phys_dirs.iter().map(String::as_str).collect::<Vec<_>>());
        let mut modules = IndexMap::new();

        for &f in prod_files {
            let physical_dir = phys(&f.path);
            let module = modules
                .entry(physical_dir.clone())
                .or_insert_with(|| InternalModule {
                    folder: folders.folder_of(&f.path, depth as u32),
                    slug: slug_map.get(&physical_dir).cloned().unwrap_or_default(),
                    physical_dir,
                    files: Vec::new(),
                    lines: 0,
                    exported_symbols: Vec::new(),
                    reexport_names: IndexSet::new(),
                    out_pairs: IndexMap::new(),
                    out_pair_symbols: HashMap::new(),
                    out_pair_import_names: HashMap::new(),
                    in_pairs: IndexMap::new(),
                    ext_packages: IndexMap::new(),
                    ext_call_targets: IndexMap::new(),
                });
            module.files.push(f);
            module.lines += u64::from(f.lines);
            module
                .reexport_names
                .extend(f.exports.keys().map(String::as_str));
        }

        for n in &input.nodes {
            if !n.exported || n.kind == "file" || !prod_file_set.contains(n.file.as_str()) {
                continue;
            }
            let Some(module) = modules.get_mut(&phys(&n.file)) else {
                continue;
            };
            module.exported_symbols.push(ExportFact {
                id: n.id.clone(),
                name: n.name.clone(),
                file: n.file.clone(),
                line: n.location.line,
                kind: n.kind.clone(),
                sig: n.signature.clone(),
                callable: n.callable == Some(true),
                is_type: n.type_only == Some(true) || is_type_kind(&n.kind),
            });
        }

        Self { modules }
    }

    pub(super) fn all(&self) -> impl Iterator<Item = &InternalModule<'a>> {
        self.modules.values()
    }

    pub(super) fn submodules(&self) -> Vec<&InternalModule<'a>> {
        let mut modules: Vec<_> = self
            .modules
            .values()
            .filter(|m| m.physical_dir != ".")
            .collect();
        modules.sort_by(|a, b| cmp_ci(&a.physical_dir, &b.physical_dir));
        modules
    }

    pub(super) fn get(&self, dir: &str) -> Option<&InternalModule<'a>> {
        self.modules.get(dir)
    }

    pub(super) fn contains(&self, dir: &str) -> bool {
        self.modules.contains_key(dir)
    }

    pub(super) fn len(&self) -> usize {
        self.modules.len()
    }

    pub(super) fn add_package(&mut self, dir: &str, package: &'a str, weight: usize) {
        if let Some(module) = self.modules.get_mut(dir) {
            *module.ext_packages.entry(package).or_default() += weight;
        }
    }

    pub(super) fn add_cross_edge(
        &mut self,
        source_dir: &str,
        target_dir: &str,
        weight: usize,
        symbol: Option<&'a str>,
        import_names: Vec<String>,
    ) {
        if let Some(target) = self.modules.get_mut(target_dir) {
            *target.in_pairs.entry(source_dir.to_string()).or_default() += weight;
        }
        if let Some(source) = self.modules.get_mut(source_dir) {
            *source.out_pairs.entry(target_dir.to_string()).or_default() += weight;
            if let Some(name) = symbol {
                source
                    .out_pair_symbols
                    .entry(target_dir.to_string())
                    .or_default()
                    .insert(name);
            } else {
                for name in import_names {
                    source
                        .out_pair_import_names
                        .entry(target_dir.to_string())
                        .or_default()
                        .insert(name);
                }
            }
        }
    }

    pub(super) fn add_ext_call_target(
        &mut self,
        target_dir: &str,
        target_id: &'a str,
        node: &'a SourceNode,
        caller_dir: &str,
        weight: usize,
    ) {
        if let Some(module) = self.modules.get_mut(target_dir) {
            let target =
                module
                    .ext_call_targets
                    .entry(target_id)
                    .or_insert_with(|| ExtCallTarget {
                        node,
                        caller_folders: HashSet::new(),
                        count: 0,
                    });
            target.caller_folders.insert(caller_dir.to_string());
            target.count += weight;
        }
    }
}
