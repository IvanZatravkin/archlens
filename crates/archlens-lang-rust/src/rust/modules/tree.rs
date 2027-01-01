use std::collections::BTreeMap;
use std::sync::Arc;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::rust::syntax::{ModuleBlockSummary, RustFileSummary, combine_cfg};
use crate::rust::types::{OrderedMap, RustTreeRoot};
use crate::rust::{DiscoveredGraph, DiscoveredModule};
use archlens_types::rust::{RustTreeAnchor, RustTreeLimit, RustTreeModule};

mod limits;

use self::limits::TreeLimits;

pub(super) type AmbiguousEntry = (String, String, Vec<String>, String);
pub(super) type CfgAbsentEntry = (Vec<String>, String, String);

pub(super) struct WalkedTree {
    pub(super) modules: Vec<RustTreeModule>,
    pub(super) file_module_ids: OrderedMap<String, String>,
    pub(super) use_cfg: FxHashMap<String, String>,
    pub(super) ambiguous: FxHashMap<String, Vec<AmbiguousEntry>>,
    pub(super) cfg_absent: FxHashMap<String, Vec<CfgAbsentEntry>>,
    pub(super) limits: Vec<RustTreeLimit>,
}

struct TreeWalker<'a> {
    discovered: &'a DiscoveredGraph,
    summaries: &'a FxHashMap<&'a str, Option<Arc<RustFileSummary>>>,
    output: OrderedMap<String, RustTreeModule>,
    file_module_ids: OrderedMap<String, String>,
    use_cfg: FxHashMap<String, String>,
    ambiguous: FxHashMap<String, Vec<AmbiguousEntry>>,
    cfg_absent: FxHashMap<String, Vec<CfgAbsentEntry>>,
    limits: TreeLimits<'a>,
}

pub(super) fn walk_roots<'a>(
    discovered: &'a DiscoveredGraph,
    files: &'a BTreeMap<String, String>,
    inventory: &'a [String],
    roots: &[RustTreeRoot],
    target_by_key: &'a FxHashMap<String, &'a RustTreeRoot>,
    summaries: &'a FxHashMap<&'a str, Option<Arc<RustFileSummary>>>,
) -> WalkedTree {
    let mut walker = TreeWalker {
        discovered,
        summaries,
        output: OrderedMap::new(),
        file_module_ids: OrderedMap::new(),
        use_cfg: FxHashMap::default(),
        ambiguous: FxHashMap::default(),
        cfg_absent: FxHashMap::default(),
        limits: TreeLimits::new(files, inventory, roots, discovered),
    };

    for root in roots {
        let key = super::root_key(&root.manifest, &root.file);
        if !target_by_key.contains_key(&key) {
            continue;
        }
        if let Some(module_index) = walker.root_module(root) {
            walker.scan_file(
                root,
                module_index,
                Vec::new(),
                None,
                RustTreeAnchor {
                    file: root.file.clone(),
                    line: 1,
                },
                &FxHashSet::default(),
            );
        }
    }

    WalkedTree {
        modules: walker.output.into_values().collect(),
        file_module_ids: walker.file_module_ids,
        use_cfg: walker.use_cfg,
        ambiguous: walker.ambiguous,
        cfg_absent: walker.cfg_absent,
        limits: walker.limits.into_vec(),
    }
}

impl TreeWalker<'_> {
    fn root_module(&self, root: &RustTreeRoot) -> Option<usize> {
        self.discovered.modules.iter().position(|module| {
            module.file_path == root.file
                && module.is_crate_root
                && self.belongs_to_root(module, root)
        })
    }

    fn belongs_to_root(&self, module: &DiscoveredModule, root: &RustTreeRoot) -> bool {
        module.root_file == root.file
            && super::root_key(
                module.crate_manifest.as_deref().unwrap_or(""),
                &module.root_file,
            ) == super::root_key(&root.manifest, &root.file)
    }

    fn scan_file(
        &mut self,
        root: &RustTreeRoot,
        module_index: usize,
        path: Vec<String>,
        inherited_cfg: Option<String>,
        anchor: RustTreeAnchor,
        active: &FxHashSet<String>,
    ) {
        let module = &self.discovered.modules[module_index];
        let root_file = module.root_file.clone();
        let module_file = module.file_path.clone();
        let is_crate_root = module.is_crate_root;
        let file_key = format!("{root_file}\0{module_file}");
        if active.contains(&file_key) {
            return;
        }
        let summary = self
            .summaries
            .get(module_file.as_str())
            .expect("discovered module has a syntax summary")
            .as_ref()
            .expect("discovered module parsed into a syntax summary")
            .clone();
        let mut next_active = active.clone();
        next_active.insert(file_key.clone());
        let id = id_at(root, &path);
        self.file_module_ids.insert(file_key, id.clone());
        self.insert_module(
            root,
            &path,
            if is_crate_root { "root" } else { "file" },
            module_file.clone(),
            inherited_cfg.clone(),
            anchor,
        );
        if let Some(line) = summary.first_error_line {
            self.limits.add(
                module_file,
                Some(line),
                "rust-parse-error",
                "tree-sitter-rust reported parse errors; some facts in this file may be missing"
                    .to_string(),
            );
        }
        self.visit_block(
            root,
            module_index,
            &path,
            inherited_cfg.as_deref(),
            &next_active,
            &summary.body,
        );
    }

    fn visit_block(
        &mut self,
        root: &RustTreeRoot,
        module_index: usize,
        parent_path: &[String],
        parent_cfg: Option<&str>,
        active: &FxHashSet<String>,
        block: &ModuleBlockSummary,
    ) {
        let module_file = self.discovered.modules[module_index].file_path.clone();
        let parent_id = id_at(root, parent_path);
        for usage in &block.uses {
            if let Some(cfg) = combine_cfg(parent_cfg, usage.rel_cfg.as_deref()) {
                self.use_cfg.insert(
                    format!(
                        "{parent_id}\0{}\0{}",
                        usage.declaration_line, usage.declaration_column
                    ),
                    cfg,
                );
            }
        }

        let mut macro_index = 0;
        for decl in &block.mod_decls {
            self.add_macro_limits(block, &module_file, decl.line, &mut macro_index);
            let effective_cfg = combine_cfg(parent_cfg, decl.own_cfg.as_deref());
            if let Some(ref own_cfg) = decl.own_cfg {
                self.limits.add(
                    module_file.clone(),
                    Some(decl.line),
                    "cfg-module",
                    format!(
                        "#[{own_cfg}] on mod {}; cfg conditions are not evaluated",
                        decl.name
                    ),
                );
            }
            let mut child_path = parent_path.to_vec();
            child_path.push(decl.name.clone());
            if let Some(ref inline_body) = decl.inline_body {
                self.insert_module(
                    root,
                    &child_path,
                    "inline",
                    module_file.clone(),
                    effective_cfg.clone(),
                    RustTreeAnchor {
                        file: module_file.clone(),
                        line: decl.line,
                    },
                );
                self.visit_block(
                    root,
                    module_index,
                    &child_path,
                    effective_cfg.as_deref(),
                    active,
                    inline_body,
                );
            } else {
                self.resolve_external_mod(
                    root,
                    module_index,
                    &child_path,
                    effective_cfg,
                    active,
                    decl,
                );
            }
        }
        self.add_macro_limits(block, &module_file, u32::MAX, &mut macro_index);
    }

    fn add_macro_limits(
        &mut self,
        block: &ModuleBlockSummary,
        module_file: &str,
        before_line: u32,
        macro_index: &mut usize,
    ) {
        while let Some((line, detail)) = block.macro_limits.get(*macro_index) {
            if *line > before_line {
                break;
            }
            self.limits.add(
                module_file.to_string(),
                Some(*line),
                "macro-module",
                detail.clone(),
            );
            *macro_index += 1;
        }
    }

    fn resolve_external_mod(
        &mut self,
        root: &RustTreeRoot,
        module_index: usize,
        child_path: &[String],
        effective_cfg: Option<String>,
        active: &FxHashSet<String>,
        decl: &crate::rust::syntax::ModDeclSummary,
    ) {
        let (module_file, has_path_attr, candidates, mount_target) = {
            let module = &self.discovered.modules[module_index];
            let mount = module
                .mounts
                .iter()
                .find(|mount| mount.line == decl.line && mount.column == decl.column)
                .expect("external module declaration has a discovery mount");
            (
                module.file_path.clone(),
                mount.has_path_attr,
                mount.candidates.clone(),
                mount.target,
            )
        };
        let parent_path = &child_path[..child_path.len() - 1];
        let detail_base = format!("mod {} in {module_file}", decl.name);
        if !has_path_attr
            && candidates
                .iter()
                .all(|candidate| self.limits.in_inventory(candidate))
        {
            let detail = format!(
                "ambiguous {detail_base}: both {} exist",
                candidates.join(" and ")
            );
            let root_key = super::root_key(&root.manifest, &root.file);
            self.ambiguous.entry(root_key).or_default().push((
                child_path.join("::"),
                detail.clone(),
                parent_path.to_vec(),
                decl.name.clone(),
            ));
            self.limits.add(
                module_file.clone(),
                Some(decl.line),
                "unsupported-module",
                detail,
            );
            return;
        }

        let target = mount_target
            .map(|index| self.discovered.modules[index].file_path.clone())
            .or_else(|| {
                candidates
                    .iter()
                    .find(|candidate| self.limits.contains_file(candidate))
                    .cloned()
            });
        let Some(target) = target else {
            if let Some(ref own_cfg) = decl.own_cfg {
                let root_key = super::root_key(&root.manifest, &root.file);
                self.cfg_absent.entry(root_key).or_default().push((
                    child_path[..child_path.len() - 1].to_vec(),
                    decl.name.clone(),
                    format!("cfg-module: #[{own_cfg}] on mod {}", decl.name),
                ));
            }
            self.limits.record_missing_target(
                &module_file,
                &candidates,
                decl.line,
                decl.own_cfg.is_some(),
                &detail_base,
            );
            return;
        };
        let child_module = self
            .discovered
            .modules
            .iter()
            .position(|child| child.file_path == target && self.belongs_to_root(child, root));
        let Some(child_module) = child_module else {
            self.limits.add(
                target,
                Some(decl.line),
                "rust-uncaptured",
                "Rust module source text was not captured".to_string(),
            );
            return;
        };

        self.insert_module(
            root,
            child_path,
            "file",
            target,
            effective_cfg.clone(),
            RustTreeAnchor {
                file: module_file.clone(),
                line: decl.line,
            },
        );
        self.scan_file(
            root,
            child_module,
            child_path.to_vec(),
            effective_cfg,
            RustTreeAnchor {
                file: module_file,
                line: decl.line,
            },
            active,
        );
    }

    fn insert_module(
        &mut self,
        root: &RustTreeRoot,
        path: &[String],
        kind: &str,
        file: String,
        cfg: Option<String>,
        anchor: RustTreeAnchor,
    ) {
        let id = id_at(root, path);
        self.output.insert(
            id.clone(),
            RustTreeModule {
                id: id.clone(),
                crate_id: root.crate_id.clone(),
                target: root.target.clone(),
                path: path.to_vec(),
                kind: kind.to_string(),
                parent: if kind == "root" {
                    None
                } else {
                    Some(id_at(root, &path[..path.len() - 1]))
                },
                file,
                cfg,
                anchor,
            },
        );
    }
}

fn id_at(root: &RustTreeRoot, path: &[String]) -> String {
    if path.is_empty() {
        root.id.clone()
    } else {
        format!("{}::{}", root.id, path.join("::"))
    }
}
