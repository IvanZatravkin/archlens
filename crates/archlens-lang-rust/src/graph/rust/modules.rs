//! arch-engine `rust/{modules,module-paths}`: the module tree of every crate root in the source
//! population.

use std::collections::BTreeMap;

use indexmap::{IndexMap, IndexSet};
use tree_sitter::{Node, Tree};

use crate::rust::cargo_facts::Crate;
use crate::rust::syntax::path_attribute;
use archlens_types::EngineSnapshot;

use crate::rust::{CrateSpec, DeclaredMod, DiscoveredGraph, ModuleBlock, discover_modules};

use super::syntax::{Src, field_text, has_inner_cfg_test, items_of};

mod classification;
mod orphans;

/// One file as one crate root reaches it.
pub(super) struct Module {
    pub file: String,
    /// `production`, `test` or `example`.
    pub kind: &'static str,
    pub crate_manifest: Option<String>,
    pub crate_root_kind: Option<&'static str>,
    pub all_reachable_via_cfg_test: bool,
    pub children: IndexMap<String, usize>,
    pub inline_children: Vec<InlineChild>,
    pub is_crate_root: bool,
    pub parent: Option<usize>,
    /// The crate root file.
    pub root: String,
    /// `line:column` of a `mod x;` to the file it names.
    pub submodule_targets: IndexMap<String, String>,
    pub unmodelled_children: IndexMap<String, String>,
    pub module_path: Option<String>,
}

pub(super) struct InlineChild {
    pub child: usize,
    pub inline: Vec<String>,
    pub name: String,
}

pub(super) enum ModuleLimit {
    Module {
        file: String,
        detail: String,
        target: Option<String>,
    },
    Path {
        file: String,
        detail: String,
        target: Option<String>,
    },
}

/// Modules in `localeCompare` path order, and what kept the tree from being complete.
pub(super) struct Loaded {
    pub modules: Vec<Module>,
    /// Indices into `modules`, in the order the report's TypeScript lists them.
    pub order: Vec<usize>,
    pub limits: Vec<ModuleLimit>,
}

fn in_src(path: &str) -> bool {
    path.starts_with("src/") || path.contains("/src/")
}

struct SyntaxBlock<'a> {
    src: Src<'a>,
    node: Node<'a>,
    in_cfg_test: bool,
}

impl ModuleBlock for SyntaxBlock<'_> {
    fn declarations(&self) -> impl Iterator<Item = DeclaredMod<'_, Self>> {
        let src = self.src;
        let container = self.in_cfg_test || has_inner_cfg_test(src, self.node);
        items_of(src, self.node)
            .into_iter()
            .filter(|item| item.node.kind() == "mod_item")
            .map(move |item| {
                let in_cfg_test = container || item.cfg_test();
                DeclaredMod {
                    name: field_text(src, item.node, "name").unwrap_or_default(),
                    path: path_attribute(&item.attributes),
                    body: item.node.child_by_field_name("body").map(|node| Self {
                        src,
                        node,
                        in_cfg_test,
                    }),
                    position: src.position(item.node),
                    in_cfg_test,
                }
            })
    }
}

fn crate_root_kind(file: &str, krate: Option<&Crate>) -> Option<&'static str> {
    if let Some(krate) = krate {
        if let Some((kind, _)) = krate.targets.iter().find(|(_, path)| path == file) {
            return Some(kind);
        }
        if krate.lib_root.as_deref() == Some(file) {
            return Some("lib");
        }
    }
    let rel = krate
        .filter(|krate| !krate.directory.is_empty())
        .and_then(|krate| file.strip_prefix(&format!("{}/", krate.directory)))
        .unwrap_or(file);
    let under =
        |dir: &str| rel.starts_with(&format!("{dir}/")) || rel.contains(&format!("/{dir}/"));
    if rel == "src/lib.rs" || rel.ends_with("/src/lib.rs") {
        return Some("lib");
    }
    if rel.starts_with("src/main.rs")
        || rel.contains("/src/main.rs")
        || rel.starts_with("src/bin/")
        || rel.contains("/src/bin/")
    {
        return Some("bin");
    }
    if in_src(rel) {
        return None;
    }
    if under("tests") {
        Some("test")
    } else if under("benches") {
        Some("bench")
    } else if under("examples") {
        Some("example")
    } else {
        None
    }
}

fn build_modules(discovered: &DiscoveredGraph, crates: &[Crate]) -> Vec<Module> {
    discovered
        .modules
        .iter()
        .map(|source| {
            let krate = source.crate_index.and_then(|index| crates.get(index));
            let mut submodule_targets: Vec<_> = source.submodule_targets.iter().collect();
            submodule_targets.sort_by_key(|(position, _)| **position);
            let submodule_targets = submodule_targets
                .into_iter()
                .map(|(position, target)| {
                    (format!("{}:{}", position.0, position.1), target.clone())
                })
                .collect();
            let module_path = discovered
                .by_file_paths
                .get(&source.file_path)
                .filter(|paths| {
                    paths.len() == 1
                        && !discovered.by_file_uncertain.contains_key(&source.file_path)
                })
                .and_then(|paths| paths.first().cloned());
            Module {
                file: source.file_path.clone(),
                kind: "production",
                crate_manifest: source.crate_manifest.clone(),
                crate_root_kind: source
                    .is_crate_root
                    .then(|| crate_root_kind(&source.file_path, krate))
                    .flatten(),
                all_reachable_via_cfg_test: true,
                children: source
                    .children
                    .iter()
                    .map(|(name, child)| (name.clone(), *child))
                    .collect(),
                inline_children: source
                    .inline_children
                    .iter()
                    .map(|(inline, name, child)| InlineChild {
                        child: *child,
                        inline: inline.clone(),
                        name: name.clone(),
                    })
                    .collect(),
                is_crate_root: source.is_crate_root,
                parent: source.parent,
                root: source.root_file.clone(),
                submodule_targets,
                unmodelled_children: source
                    .unmodelled_children
                    .iter()
                    .map(|(name, detail)| (name.clone(), detail.clone()))
                    .collect(),
                module_path,
            }
        })
        .collect()
}

fn emit_missing_target_limits(
    snapshot: &EngineSnapshot,
    trees: &BTreeMap<String, Tree>,
    crates: &[Crate],
    limits: &mut Vec<ModuleLimit>,
) {
    let mut missing: IndexSet<&String> = IndexSet::new();
    for krate in crates {
        let declared = krate
            .targets
            .iter()
            .filter(|(kind, path)| *kind != "lib" || snapshot.files.contains_key(path))
            .map(|(_, path)| path);
        missing.extend(
            krate
                .target_roots
                .iter()
                .chain(declared)
                .filter(|path| !trees.contains_key(*path)),
        );
    }
    for file in missing {
        limits.push(ModuleLimit::Path {
            file: file.clone(),
            detail: format!("Rust target root {file} is outside the selected source population."),
            target: Some(file.clone()),
        });
    }
}

/// `loadRustModules`. `sources` are the captured `.rs` files in code-unit order.
pub(super) fn load_modules(
    snapshot: &EngineSnapshot,
    sources: &[String],
    trees: &BTreeMap<String, Tree>,
    crates: &[Crate],
) -> Loaded {
    let source_paths: Vec<&str> = sources.iter().map(String::as_str).collect();
    let crate_specs: Vec<CrateSpec<'_>> = crates
        .iter()
        .map(|krate| CrateSpec {
            manifest: &krate.manifest,
            directory: &krate.directory,
            lib_root: krate.lib_root.as_deref(),
            target_roots: &krate.target_roots,
            target_paths: krate
                .targets
                .iter()
                .map(|(_, path)| path.as_str())
                .collect(),
        })
        .collect();
    let mut discovered = discover_modules(&source_paths, &crate_specs, |file| {
        let node = trees.get(file)?.root_node();
        let (file, text) = snapshot.files.get_key_value(file)?;
        let block = SyntaxBlock {
            src: Src { file, text },
            node,
            in_cfg_test: false,
        };
        Some((block, node.has_error()))
    });
    let mut modules = build_modules(&discovered, crates);
    let mut limits = std::mem::take(&mut discovered.missing_modules)
        .into_iter()
        .map(|missing| ModuleLimit::Module {
            file: missing.file,
            detail: missing.detail,
            target: missing.target,
        })
        .collect();
    emit_missing_target_limits(snapshot, trees, crates, &mut limits);
    classification::classify_cfg_test_and_kind(snapshot, trees, &discovered, &mut modules);
    classification::emit_path_limits(&discovered, &modules, &mut limits);
    orphans::orphan_limits(snapshot, &discovered, &mut limits);
    Loaded {
        modules,
        order: discovered.order,
        limits,
    }
}
