use std::sync::Arc;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::rust::DiscoveredGraph;
use crate::rust::syntax::{ModuleBlockSummary, RustFileSummary};
use crate::rust::types::{OrderedMap, RustTreeRoot};

use super::tree::WalkedTree;

#[derive(Clone, Debug)]
pub(crate) struct RawUse {
    pub(crate) segments: Vec<String>,
    pub(crate) alias: Option<String>,
    pub(crate) is_pub: bool,
    pub(crate) line: u32,
    pub(crate) declaration_line: u32,
    pub(crate) declaration_column: u32,
    pub(crate) unparsed: bool,
    pub(crate) raw_path: String,
    pub(crate) scope_key: String,
}

#[derive(Clone, Debug)]
pub(crate) struct ImportedSymbol {
    pub(crate) target_id: usize,
    pub(crate) is_module: bool,
    pub(crate) item_name: Option<String>,
    pub(crate) unverified: bool,
}

pub(crate) struct ModNode {
    pub(crate) id: String,
    pub(crate) file_path: String,
    pub(crate) root_idx: usize,
    pub(crate) parent: Option<usize>,
    pub(crate) crate_manifest: Option<String>,
    pub(crate) children: OrderedMap<String, usize>,
    pub(crate) unmodelled_children: FxHashMap<String, String>,
    pub(crate) local_decls: FxHashSet<String>,
    pub(crate) enum_variants: FxHashMap<String, FxHashSet<String>>,
    pub(crate) has_glob_reexport: bool,
    pub(crate) has_item_macro: bool,
    pub(crate) raw_uses: Vec<RawUse>,
    pub(crate) imported_symbols: FxHashMap<String, ImportedSymbol>,
    pub(crate) scoped_imported_symbols: FxHashMap<String, FxHashMap<String, ImportedSymbol>>,
    pub(crate) reexported_modules: FxHashMap<String, usize>,
    pub(crate) reexported_external_items: FxHashSet<String>,
    pub(crate) exported_macros: FxHashSet<String>,
}

type FilteredModule = (usize, Option<(String, String)>);

struct NodeArena {
    nodes: Vec<ModNode>,
    index_by_id: FxHashMap<String, usize>,
    index_by_module: FxHashMap<usize, usize>,
}

pub(super) fn build_mod_nodes(
    discovered: &DiscoveredGraph,
    walked: &WalkedTree,
    target_by_key: &FxHashMap<String, &RustTreeRoot>,
    summaries: &FxHashMap<&str, Option<Arc<RustFileSummary>>>,
) -> (Vec<ModNode>, FxHashMap<String, String>) {
    let filtered = filter_modules(discovered, walked, target_by_key);
    let mut arena = wire_parents_and_children(discovered, &filtered);
    populate_module_blocks(discovered, summaries, &filtered, &mut arena);
    wire_inline_children(discovered, &filtered, &mut arena);
    let module_id_by_node = map_module_ids(walked, &arena);
    attach_unmodelled_reasons(walked, &mut arena);
    (arena.nodes, module_id_by_node)
}

fn filter_modules(
    discovered: &DiscoveredGraph,
    walked: &WalkedTree,
    target_by_key: &FxHashMap<String, &RustTreeRoot>,
) -> Vec<FilteredModule> {
    let mut filtered = Vec::new();
    for &module_index in &discovered.order {
        let module = &discovered.modules[module_index];
        let root = super::root_key(
            module.crate_manifest.as_deref().unwrap_or(""),
            &module.root_file,
        );
        if !target_by_key.contains_key(&root) {
            continue;
        }
        let module_path = module.module_path.as_deref().unwrap_or("crate");
        let suffix = module_path
            .split("::")
            .skip(1)
            .collect::<Vec<&str>>()
            .join("::");
        let ambiguous = walked.ambiguous.get(&root).is_some_and(|entries| {
            entries
                .iter()
                .any(|(path, _, _, _)| suffix == *path || suffix.starts_with(&format!("{path}::")))
        });
        if ambiguous {
            continue;
        }
        let extra = walked.ambiguous.get(&root).and_then(|entries| {
            entries
                .iter()
                .find(|(_, _, parent, _)| suffix == parent.join("::"))
                .map(|(_, detail, _, name)| (name.clone(), format!("unsupported-module: {detail}")))
        });
        filtered.push((module_index, extra));
    }
    filtered
}

fn wire_parents_and_children(
    discovered: &DiscoveredGraph,
    filtered: &[FilteredModule],
) -> NodeArena {
    let mut inline_module_indices = FxHashSet::default();
    for (module_index, _) in filtered {
        for (_, _, child_index) in &discovered.modules[*module_index].inline_children {
            inline_module_indices.insert(*child_index);
        }
    }

    let mut nodes = Vec::with_capacity(filtered.len());
    let mut index_by_id = FxHashMap::default();
    let mut index_by_module = FxHashMap::default();
    for (module_index, extra) in filtered {
        let module = &discovered.modules[*module_index];
        let id = format!("{}\0{}", module.root_file, module.file_path);
        let index = nodes.len();
        let mut unmodelled_children = module.unmodelled_children.clone();
        if let Some((name, reason)) = extra {
            unmodelled_children.insert(name.clone(), reason.clone());
        }
        nodes.push(ModNode {
            id: id.clone(),
            file_path: module.file_path.clone(),
            root_idx: index,
            parent: None,
            crate_manifest: module.crate_manifest.clone(),
            children: OrderedMap::new(),
            unmodelled_children,
            local_decls: FxHashSet::default(),
            enum_variants: FxHashMap::default(),
            has_glob_reexport: false,
            has_item_macro: false,
            raw_uses: Vec::new(),
            imported_symbols: FxHashMap::default(),
            scoped_imported_symbols: FxHashMap::default(),
            reexported_modules: FxHashMap::default(),
            reexported_external_items: FxHashSet::default(),
            exported_macros: FxHashSet::default(),
        });
        index_by_id.insert(id, index);
        index_by_module.insert(*module_index, index);
    }

    for (module_index, _) in filtered {
        let module = &discovered.modules[*module_index];
        let index = index_by_module[module_index];
        let root_node_id = format!("{}\0{}", module.root_file, module.root_file);
        if let Some(&root_index) = index_by_id.get(&root_node_id) {
            nodes[index].root_idx = root_index;
        }
        if !inline_module_indices.contains(module_index)
            && let Some(parent_module) = module.parent
            && let Some(&parent_index) = index_by_module.get(&parent_module)
        {
            nodes[index].parent = Some(parent_index);
        }
        for (name, child_module) in module.children.iter() {
            if let Some(&child_index) = index_by_module.get(child_module) {
                nodes[index].children.insert(name.clone(), child_index);
            }
        }
    }
    NodeArena {
        nodes,
        index_by_id,
        index_by_module,
    }
}

fn populate_module_block(block: &ModuleBlockSummary, current: usize, arena: &mut NodeArena) {
    let current_id = arena.nodes[current].id.clone();
    {
        let node = &mut arena.nodes[current];
        for name in &block.exported_macros {
            node.exported_macros.insert(name.clone());
        }
        for name in &block.decls {
            node.local_decls.insert(name.clone());
        }
        for (enum_name, variants) in &block.enum_variants {
            let set = node.enum_variants.entry(enum_name.clone()).or_default();
            for variant in variants {
                set.insert(variant.clone());
            }
        }
        if block.has_glob_reexport {
            node.has_glob_reexport = true;
        }
        if block.has_item_macro {
            node.has_item_macro = true;
        }
        let file_path = node.file_path.clone();
        for (line, module_name) in &block.macro_mod_decls {
            node.unmodelled_children.insert(
                module_name.clone(),
                format!("macro-module at {file_path}:{line}"),
            );
        }
        for usage in &block.uses {
            node.raw_uses.push(RawUse {
                segments: usage.segments.clone(),
                alias: usage.alias.clone(),
                is_pub: usage.is_pub,
                line: usage.line,
                declaration_line: usage.declaration_line,
                declaration_column: usage.declaration_column,
                unparsed: usage.unparsed,
                raw_path: usage.raw_path.clone(),
                scope_key: format!("{current_id}{}", usage.scope_suffix),
            });
        }
    }

    for declaration in &block.mod_decls {
        let Some(ref inline_body) = declaration.inline_body else {
            continue;
        };
        let inline_id = format!("{current_id}::{}", declaration.name);
        let inline_index = arena.nodes.len();
        let file_path = arena.nodes[current].file_path.clone();
        let root_index = arena.nodes[current].root_idx;
        let crate_manifest = arena.nodes[current].crate_manifest.clone();
        arena.nodes.push(ModNode {
            id: inline_id.clone(),
            file_path,
            root_idx: root_index,
            parent: Some(current),
            crate_manifest,
            children: OrderedMap::new(),
            unmodelled_children: FxHashMap::default(),
            local_decls: FxHashSet::default(),
            enum_variants: FxHashMap::default(),
            has_glob_reexport: false,
            has_item_macro: false,
            raw_uses: Vec::new(),
            imported_symbols: FxHashMap::default(),
            scoped_imported_symbols: FxHashMap::default(),
            reexported_modules: FxHashMap::default(),
            reexported_external_items: FxHashSet::default(),
            exported_macros: FxHashSet::default(),
        });
        arena.nodes[current]
            .children
            .insert(declaration.name.clone(), inline_index);
        arena.index_by_id.insert(inline_id, inline_index);
        populate_module_block(inline_body, inline_index, arena);
    }
}

fn populate_module_blocks(
    discovered: &DiscoveredGraph,
    summaries: &FxHashMap<&str, Option<Arc<RustFileSummary>>>,
    filtered: &[FilteredModule],
    arena: &mut NodeArena,
) {
    for (module_index, _) in filtered {
        let module = &discovered.modules[*module_index];
        let summary = summaries
            .get(module.file_path.as_str())
            .and_then(Option::as_deref)
            .expect("discovered Rust module has a parsed summary");
        let index = arena.index_by_module[module_index];
        populate_module_block(&summary.body, index, arena);
    }
}

fn wire_inline_children(
    discovered: &DiscoveredGraph,
    filtered: &[FilteredModule],
    arena: &mut NodeArena,
) {
    for (module_index, _) in filtered {
        let module = &discovered.modules[*module_index];
        let index = arena.index_by_module[module_index];
        for (inline, name, child_module) in &module.inline_children {
            if let Some(&child_index) = arena.index_by_module.get(child_module) {
                let mut owner = Some(index);
                for segment in inline {
                    owner = owner.and_then(|owner_index| {
                        arena.nodes[owner_index].children.get(segment).copied()
                    });
                }
                if let Some(owner_index) = owner {
                    arena.nodes[owner_index]
                        .children
                        .insert(name.clone(), child_index);
                    arena.nodes[child_index].parent = Some(owner_index);
                }
            }
        }
    }
}

fn map_inline(
    index: usize,
    parent_id: &str,
    nodes: &[ModNode],
    module_id_by_node: &mut FxHashMap<String, String>,
) {
    module_id_by_node.insert(nodes[index].id.clone(), parent_id.to_string());
    let file_path = nodes[index].file_path.as_str();
    for &child_index in nodes[index].children.values() {
        if nodes[child_index].file_path == file_path {
            let segment = nodes[child_index].id.rsplit("::").next().unwrap_or("");
            let child_id = format!("{parent_id}::{segment}");
            map_inline(child_index, &child_id, nodes, module_id_by_node);
        }
    }
}

fn map_module_ids(walked: &WalkedTree, arena: &NodeArena) -> FxHashMap<String, String> {
    let mut module_id_by_node = FxHashMap::default();
    for (file_key, module_id) in walked.file_module_ids.iter() {
        module_id_by_node.insert(file_key.clone(), module_id.clone());
    }
    for (file_key, module_id) in walked.file_module_ids.iter() {
        if let Some(&index) = arena.index_by_id.get(file_key) {
            map_inline(index, module_id, &arena.nodes, &mut module_id_by_node);
        }
    }
    module_id_by_node
}

fn attach_unmodelled_reasons(walked: &WalkedTree, arena: &mut NodeArena) {
    for (root, entries) in &walked.ambiguous {
        let Some((_, root_file)) = root.split_once('\0') else {
            continue;
        };
        let Some(&root_index) = arena.index_by_id.get(&format!("{root_file}\0{root_file}")) else {
            continue;
        };
        for (_, detail, parent, name) in entries {
            let mut current = Some(root_index);
            for segment in parent {
                current =
                    current.and_then(|index| arena.nodes[index].children.get(segment).copied());
            }
            if let Some(index) = current {
                arena.nodes[index]
                    .unmodelled_children
                    .insert(name.clone(), format!("unsupported-module: {detail}"));
            }
        }
    }
    for (root, entries) in &walked.cfg_absent {
        let Some((_, root_file)) = root.split_once('\0') else {
            continue;
        };
        let Some(&root_index) = arena.index_by_id.get(&format!("{root_file}\0{root_file}")) else {
            continue;
        };
        for (parent, name, reason) in entries {
            let mut current = Some(root_index);
            for segment in parent {
                current =
                    current.and_then(|index| arena.nodes[index].children.get(segment).copied());
            }
            if let Some(index) = current {
                arena.nodes[index]
                    .unmodelled_children
                    .insert(name.clone(), reason.clone());
            }
        }
    }
}
