mod paths;

use std::collections::BTreeSet;
use std::sync::OnceLock;

use indexmap::IndexSet;
use regex::Regex;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::rust::cargo::{dir_of, posix_join};
use crate::rust::syntax::unraw_identifier;
use crate::rust::types::OrderedMap;
use archlens_engine::snapshot::js_locale_cmp;
use paths::resolve_module_paths;

pub(crate) struct CrateSpec<'a> {
    pub(crate) manifest: &'a str,
    pub(crate) directory: &'a str,
    pub(crate) lib_root: Option<&'a str>,
    pub(crate) target_roots: &'a [String],
    pub(crate) target_paths: Vec<&'a str>,
}

// @topic rust-cargo-analysis
/// Only direct declarations, in source order and with the caller's position units.
pub(crate) trait ModuleBlock: Sized {
    fn declarations(&self) -> impl Iterator<Item = DeclaredMod<'_, Self>>;
}

pub(crate) struct DeclaredMod<'a, B> {
    pub(crate) name: &'a str,
    pub(crate) path: Option<&'a str>,
    pub(crate) body: Option<B>,
    pub(crate) position: (u32, u32),
    pub(crate) in_cfg_test: bool,
}

pub(crate) struct ModuleMount {
    pub(crate) has_path_attr: bool,
    pub(crate) line: u32,
    pub(crate) column: u32,
    pub(crate) candidates: Vec<String>,
    pub(crate) target: Option<usize>,
}

pub(crate) struct DiscoveredEdge {
    pub(crate) from: usize,
    pub(crate) to: usize,
    pub(crate) in_cfg_test: bool,
    pub(crate) suffix: String,
}

pub(crate) struct MissingModule {
    pub(crate) file: String,
    pub(crate) detail: String,
    pub(crate) target: Option<String>,
}

pub(crate) struct DiscoveredModule {
    pub(crate) file_path: String,
    pub(crate) root_file: String,
    pub(crate) crate_index: Option<usize>,
    pub(crate) crate_manifest: Option<String>,
    pub(crate) is_crate_root: bool,
    pub(crate) parent: Option<usize>,
    pub(crate) children: OrderedMap<String, usize>,
    pub(crate) inline_children: Vec<(Vec<String>, String, usize)>,
    pub(crate) unmodelled_children: FxHashMap<String, String>,
    pub(crate) submodule_targets: FxHashMap<(u32, u32), String>,
    pub(crate) mounts: Vec<ModuleMount>,
    pub(crate) module_path: Option<String>,
}

pub(crate) struct DiscoveredGraph {
    pub(crate) modules: Vec<DiscoveredModule>,
    pub(crate) order: Vec<usize>,
    pub(crate) edges: Vec<Vec<DiscoveredEdge>>,
    pub(crate) parse_failures: Vec<String>,
    pub(crate) missing_modules: Vec<MissingModule>,
    pub(crate) orphans: Vec<String>,
    pub(crate) by_file_paths: FxHashMap<String, BTreeSet<String>>,
    pub(crate) by_file_uncertain: FxHashMap<String, IndexSet<String>>,
}

fn is_crate_root_file(path: &str) -> bool {
    static SRC_RE: OnceLock<Regex> = OnceLock::new();
    static OTHER_RE: OnceLock<Regex> = OnceLock::new();
    let src_re = SRC_RE.get_or_init(|| {
        Regex::new(r"(?:^|/)src/(?:lib\.rs|main\.rs|bin/[^/]+\.rs|bin/[^/]+/main\.rs)$").unwrap()
    });
    if src_re.is_match(path) {
        return true;
    }
    if path.starts_with("src/") || path.contains("/src/") {
        return false;
    }
    let other_re = OTHER_RE
        .get_or_init(|| Regex::new(r"^(?:.*/)?(?:tests|benches|examples)/[^/]+\.rs$").unwrap());
    other_re.is_match(path)
}

fn crate_for_root(crates: &[CrateSpec<'_>], crate_root: &str) -> Option<usize> {
    let mut best: Option<usize> = None;
    for (index, spec) in crates.iter().enumerate() {
        let matches = spec.lib_root == Some(crate_root)
            || spec.target_roots.iter().any(|root| root == crate_root)
            || spec.target_paths.contains(&crate_root)
            || spec.directory.is_empty()
            || crate_root
                .strip_prefix(spec.directory)
                .is_some_and(|suffix| suffix.starts_with('/'));
        if matches
            && best
                .is_none_or(|best_index| crates[best_index].directory.len() < spec.directory.len())
        {
            best = Some(index);
        }
    }
    best
}

fn strip_rs_suffix(path: &str) -> &str {
    let suffix_start = path.len().saturating_sub(3);
    if path
        .get(suffix_start..)
        .is_some_and(|suffix| suffix.eq_ignore_ascii_case(".rs"))
    {
        path.get(..suffix_start).unwrap_or(path)
    } else {
        path
    }
}

struct Loader<'a, 's, 'c, F> {
    population: FxHashSet<&'s str>,
    crates: &'c [CrateSpec<'a>],
    file_block: F,
    modules: Vec<DiscoveredModule>,
    edges: Vec<Vec<DiscoveredEdge>>,
    module_by_key: FxHashMap<(String, String), usize>,
    recovered: Vec<bool>,
    parse_failures: Vec<String>,
    missing_modules: Vec<MissingModule>,
}

impl<'a, 's, 'c, F, B: ModuleBlock> Loader<'a, 's, 'c, F>
where
    F: Fn(&str) -> Option<(B, bool)>,
{
    fn load_roots(&mut self, sources: &[&str]) {
        for &file in sources {
            let crate_index = crate_for_root(self.crates, file);
            let explicit = self.crates.iter().any(|spec| {
                spec.lib_root == Some(file)
                    || spec.target_roots.iter().any(|root| root == file)
                    || spec.target_paths.contains(&file)
            });
            if (self.crates.is_empty() || crate_index.is_some())
                && (is_crate_root_file(file) || explicit)
            {
                self.load(file, None, file, crate_index);
            }
        }
    }

    fn load(
        &mut self,
        file_path: &str,
        parent: Option<usize>,
        root_file: &str,
        crate_index: Option<usize>,
    ) -> Option<usize> {
        let key = (root_file.to_string(), file_path.to_string());
        if let Some(&index) = self.module_by_key.get(&key) {
            return Some(index);
        }
        let Some((block, has_error)) = (self.file_block)(file_path) else {
            self.parse_failures.push(file_path.to_string());
            return None;
        };
        let index = self.modules.len();
        let crate_manifest = crate_index.map(|i| self.crates[i].manifest.to_string());
        self.modules.push(DiscoveredModule {
            file_path: file_path.to_string(),
            root_file: root_file.to_string(),
            crate_index,
            crate_manifest,
            is_crate_root: parent.is_none(),
            parent,
            children: OrderedMap::new(),
            inline_children: Vec::new(),
            unmodelled_children: FxHashMap::default(),
            submodule_targets: FxHashMap::default(),
            mounts: Vec::new(),
            module_path: None,
        });
        self.edges.push(Vec::new());
        self.module_by_key.insert(key, index);
        self.recovered.push(has_error);
        let base = if parent.is_none() || file_path.ends_with("/mod.rs") || file_path == "mod.rs" {
            dir_of(file_path)
        } else {
            strip_rs_suffix(file_path)
        };
        self.load_block(index, root_file, block, base, &mut Vec::new());
        Some(index)
    }

    fn load_block(
        &mut self,
        parent: usize,
        root_file: &str,
        block: B,
        base: &str,
        inline: &mut Vec<String>,
    ) {
        for decl in block.declarations() {
            // A file-level #[path] starts beside the file, even in a non-mod.rs module.
            let directory = if inline.is_empty() && decl.path.is_some() {
                dir_of(&self.modules[parent].file_path)
            } else {
                base
            };
            let stem = decl.path.unwrap_or_else(|| unraw_identifier(decl.name));
            if let Some(body) = decl.body {
                let next = posix_join(directory, stem);
                inline.push(decl.name.to_string());
                self.load_block(parent, root_file, body, &next, inline);
                inline.pop();
                continue;
            }
            let candidates = if decl.path.is_some() {
                vec![posix_join(directory, stem)]
            } else {
                vec![
                    posix_join(directory, &format!("{stem}.rs")),
                    posix_join(directory, &format!("{stem}/mod.rs")),
                ]
            };
            let target = self.load_decl(parent, root_file, inline, &decl, &candidates);
            let (line, column) = decl.position;
            self.modules[parent].mounts.push(ModuleMount {
                has_path_attr: decl.path.is_some(),
                line,
                column,
                candidates,
                target,
            });
        }
    }

    fn load_decl(
        &mut self,
        parent: usize,
        root_file: &str,
        inline: &[String],
        decl: &DeclaredMod<'_, B>,
        candidates: &[String],
    ) -> Option<usize> {
        let Some(child_file) = candidates
            .iter()
            .find(|candidate| self.population.contains(candidate.as_str()))
        else {
            self.record_missing(parent, inline, decl.name, candidates);
            return None;
        };
        let crate_index = self.modules[parent].crate_index;
        let child = self.load(child_file, Some(parent), root_file, crate_index)?;
        let module = &mut self.modules[parent];
        module
            .submodule_targets
            .insert(decl.position, child_file.clone());
        let name = decl.name.to_string();
        let suffix = if inline.is_empty() {
            name.clone()
        } else {
            format!("{}::{name}", inline.join("::"))
        };
        self.edges[parent].push(DiscoveredEdge {
            from: parent,
            to: child,
            in_cfg_test: decl.in_cfg_test,
            suffix,
        });
        // A self-mount is path conflict evidence, but cannot be a child of its own file.
        if child == parent {
            return Some(child);
        }
        if inline.is_empty() {
            module.children.insert(name, child);
        } else {
            module.inline_children.push((inline.to_vec(), name, child));
        }
        Some(child)
    }

    fn record_missing(
        &mut self,
        parent: usize,
        inline: &[String],
        name: &str,
        candidates: &[String],
    ) {
        let file = self.modules[parent].file_path.clone();
        let detail = format!(
            "WHAT: `mod {};` in {} resolves to none of {} in the source population.\nWHY: Every module declaration must resolve to a source file, or its uses and tests would be missing from the facts.\nHOW: Add the file, widen the selected source globs to include it, or remove the declaration.",
            name,
            file,
            candidates.join(", ")
        );
        self.missing_modules.push(MissingModule {
            file,
            detail: detail.clone(),
            target: candidates.first().cloned(),
        });
        if inline.is_empty() {
            self.modules[parent]
                .unmodelled_children
                .insert(name.to_string(), detail);
        }
    }

    fn finish(self, sources: &[&str]) -> DiscoveredGraph {
        let (paths, uncertain) = resolve_module_paths(&self.modules, &self.edges, &self.recovered);
        let mut by_file_paths: FxHashMap<String, BTreeSet<String>> = FxHashMap::default();
        let mut by_file_uncertain: FxHashMap<String, IndexSet<String>> = FxHashMap::default();
        for (index, module) in self.modules.iter().enumerate() {
            if let Some(path) = paths.get(&index) {
                by_file_paths
                    .entry(module.file_path.clone())
                    .or_default()
                    .insert(path.clone());
            }
            if let Some(reason) = uncertain.get(&index) {
                by_file_uncertain
                    .entry(module.file_path.clone())
                    .or_default()
                    .insert(reason.clone());
            }
        }
        let mut modules = self.modules;
        for module in &mut modules {
            if let Some(paths) = by_file_paths.get(&module.file_path)
                && paths.len() == 1
                && !by_file_uncertain.contains_key(&module.file_path)
            {
                module.module_path = paths.iter().next().cloned();
            }
        }
        let claimed: FxHashSet<&str> = modules
            .iter()
            .map(|module| module.file_path.as_str())
            .collect();
        let orphans = sources
            .iter()
            .filter(|file| !claimed.contains(**file))
            .map(|file| (*file).to_string())
            .collect();
        let mut order: Vec<usize> = (0..modules.len()).collect();
        order.sort_by(|a, b| js_locale_cmp(&modules[*a].file_path, &modules[*b].file_path));
        DiscoveredGraph {
            modules,
            order,
            edges: self.edges,
            parse_failures: self.parse_failures,
            missing_modules: self.missing_modules,
            orphans,
            by_file_paths,
            by_file_uncertain,
        }
    }
}

pub(crate) fn discover_modules<B: ModuleBlock>(
    sources: &[&str],
    crates: &[CrateSpec<'_>],
    file_block: impl Fn(&str) -> Option<(B, bool)>,
) -> DiscoveredGraph {
    let mut loader = Loader {
        population: sources.iter().copied().collect(),
        crates,
        file_block,
        modules: Vec::new(),
        edges: Vec::new(),
        module_by_key: FxHashMap::default(),
        recovered: Vec::new(),
        parse_failures: Vec::new(),
        missing_modules: Vec::new(),
    };
    loader.load_roots(sources);
    loader.finish(sources)
}
