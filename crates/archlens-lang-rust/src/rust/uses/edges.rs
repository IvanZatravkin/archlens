use indexmap::IndexSet;
use rustc_hash::{FxBuildHasher, FxHashMap, FxHashSet};

use crate::rust::modules::nodes::RawUse;
use crate::rust::modules::{ImportedSymbol, ModNode};
use crate::rust::types::{OrderedMap, RustCrateInput, RustCrateUseDependency};
use archlens_engine::snapshot::js_cmp;
use archlens_types::rust::{RustTreeAnchor, RustTreeLimit, RustTreeUse};

use super::{UseCtx, UseOutcome, suffix};

struct EdgeCollection {
    limits: Vec<RustTreeLimit>,
    seen_limits: FxHashSet<(String, Option<u32>, String, String)>,
    uses: Vec<RustTreeUse>,
    seen_uses: FxHashSet<(String, String, String)>,
    unverified: OrderedMap<usize, IndexSet<String, FxBuildHasher>>,
}

impl EdgeCollection {
    fn new() -> Self {
        Self {
            limits: Vec::new(),
            seen_limits: FxHashSet::default(),
            uses: Vec::new(),
            seen_uses: FxHashSet::default(),
            unverified: OrderedMap::new(),
        }
    }

    fn add_limit(&mut self, file: String, line: Option<u32>, kind: &str, detail: String) {
        let key = (file.clone(), line, kind.to_string(), detail.clone());
        if self.seen_limits.insert(key) {
            self.limits.push(RustTreeLimit {
                kind: kind.to_string(),
                file,
                line,
                detail,
            });
        }
    }
}

fn build_use_context<'a>(
    mod_nodes: &[ModNode],
    crates: &'a [RustCrateInput],
    dependencies: &'a [RustCrateUseDependency],
) -> UseCtx<'a> {
    let crate_by_manifest: FxHashMap<&str, &RustCrateInput> =
        crates.iter().map(|c| (c.manifest.as_str(), c)).collect();
    let mut lib_root_by_manifest: FxHashMap<&str, usize> = FxHashMap::default();
    for c in crates {
        let lib_node = mod_nodes.iter().position(|m| {
            m.crate_manifest.as_deref() == Some(c.manifest.as_str())
                && m.parent.is_none()
                && (c.lib_root.as_deref() == Some(m.file_path.as_str())
                    || m.file_path == "src/lib.rs"
                    || m.file_path.ends_with("/src/lib.rs")
                    || (c.lib_root.is_none()
                        && c.target_roots.first().map(|s| s.as_str())
                            == Some(m.file_path.as_str())))
        });
        if let Some(idx) = lib_node {
            lib_root_by_manifest.insert(c.manifest.as_str(), idx);
        }
    }
    let mut root_macros: FxHashMap<usize, FxHashSet<String>> = FxHashMap::default();
    for m in mod_nodes {
        if !m.exported_macros.is_empty() {
            let entry = root_macros.entry(m.root_idx).or_default();
            for name in &m.exported_macros {
                entry.insert(name.clone());
            }
        }
    }
    UseCtx {
        crate_by_manifest,
        lib_root_by_manifest,
        root_macros,
        dependencies,
    }
}

fn update_import(
    ctx: &UseCtx<'_>,
    mod_nodes: &mut [ModNode],
    mod_idx: usize,
    use_idx: usize,
) -> bool {
    if mod_nodes[mod_idx].raw_uses[use_idx].unparsed {
        return false;
    }
    let (segs, scope_key, is_pub, local) = {
        let raw = &mod_nodes[mod_idx].raw_uses[use_idx];
        let res_local = raw
            .alias
            .as_deref()
            .or_else(|| raw.segments.last().map(|s| s.as_str()))
            .map(|s| s.to_string());
        (
            raw.segments.clone(),
            raw.scope_key.clone(),
            raw.is_pub,
            res_local,
        )
    };
    let result = suffix::resolve_segments(ctx, mod_nodes, mod_idx, &segs, &scope_key);
    if matches!(result, UseOutcome::Unresolved(_)) {
        return false;
    }
    let Some(local) = local else { return false };
    if local.is_empty() || matches!(local.as_str(), "*" | "self" | "super") {
        return false;
    }
    match result {
        UseOutcome::External => {
            is_pub && mod_nodes[mod_idx].reexported_external_items.insert(local)
        }
        UseOutcome::Local {
            target,
            is_module_target,
            item_name,
        } => {
            let next = ImportedSymbol {
                target_id: target,
                is_module: is_module_target,
                item_name: Some(item_name.unwrap_or_else(|| local.clone())),
                unverified: false,
            };
            let prev = mod_nodes[mod_idx].imported_symbols.get(&local);
            let mut changed = false;
            if prev.is_none() || (prev.unwrap().unverified && !next.unverified) {
                mod_nodes[mod_idx]
                    .imported_symbols
                    .insert(local.clone(), next);
                changed = true;
            }
            if is_pub
                && is_module_target
                && !mod_nodes[mod_idx].reexported_modules.contains_key(&local)
            {
                mod_nodes[mod_idx].reexported_modules.insert(local, target);
                changed = true;
            }
            changed
        }
        UseOutcome::Unverified { target, name, .. } => {
            let next = ImportedSymbol {
                target_id: target,
                is_module: false,
                item_name: Some(name),
                unverified: true,
            };
            if let std::collections::hash_map::Entry::Vacant(entry) =
                mod_nodes[mod_idx].imported_symbols.entry(local)
            {
                entry.insert(next);
                true
            } else {
                false
            }
        }
        UseOutcome::Unresolved(_) => false,
    }
}

fn resolve_imports(ctx: &UseCtx<'_>, mod_nodes: &mut [ModNode]) {
    let max_passes = (mod_nodes.len() + 2).max(16);
    for _ in 0..max_passes {
        let mut changed = false;
        let len = mod_nodes.len();
        for i in 0..len {
            let use_count = mod_nodes[i].raw_uses.len();
            for u in 0..use_count {
                if update_import(ctx, mod_nodes, i, u) {
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
}

fn module_edge_target(
    ctx: &UseCtx<'_>,
    mod_nodes: &[ModNode],
    module_ids: &FxHashMap<String, String>,
    target: usize,
) -> (Option<String>, Option<String>) {
    let node = &mod_nodes[target];
    (
        module_ids.get(&node.id).cloned(),
        node.crate_manifest
            .as_deref()
            .and_then(|cm| ctx.crate_by_manifest.get(cm))
            .map(|c| c.id.clone()),
    )
}

fn unresolved_dependency_target(
    ctx: &UseCtx<'_>,
    mod_nodes: &[ModNode],
    node: &ModNode,
    raw: &RawUse,
) -> Option<String> {
    let rooted = raw.segments.first().map(|s| s.as_str()) == Some("::");
    let first = raw
        .segments
        .get(if rooted { 1 } else { 0 })
        .map(|s| s.as_str());
    first.and_then(|f| {
        if !rooted && node.children.contains_key(f) {
            return None;
        }
        let dep = ctx.dependencies.iter().find(|d| {
            node.crate_manifest.as_deref() == Some(d.from_manifest.as_str()) && d.alias == f
        })?;
        if mod_nodes.iter().any(|mn| {
            mn.crate_manifest.as_deref() == Some(dep.to_manifest.as_str()) && mn.parent.is_none()
        }) {
            return None;
        }
        ctx.crate_by_manifest
            .get(dep.to_manifest.as_str())
            .map(|c| c.id.clone())
    })
}

fn resolve_edge_target(
    ctx: &UseCtx<'_>,
    mod_nodes: &[ModNode],
    module_ids: &FxHashMap<String, String>,
    node: &ModNode,
    raw: &RawUse,
    result: &UseOutcome,
    unverified: &mut OrderedMap<usize, IndexSet<String, FxBuildHasher>>,
) -> (Option<String>, Option<String>) {
    match result {
        UseOutcome::Local { target, .. } => module_edge_target(ctx, mod_nodes, module_ids, *target),
        UseOutcome::Unverified {
            target,
            module_id,
            name,
        } => {
            unverified.or_default_mut(*module_id).insert(name.clone());
            module_edge_target(ctx, mod_nodes, module_ids, *target)
        }
        UseOutcome::Unresolved(None) => {
            let target = unresolved_dependency_target(ctx, mod_nodes, node, raw);
            (target.clone(), target)
        }
        UseOutcome::Unresolved(Some(_)) | UseOutcome::External => (None, None),
    }
}

fn unresolved_detail(result: &UseOutcome, path: &str, from: &str) -> String {
    match result {
        UseOutcome::Unresolved(Some(reason)) => {
            format!("cannot resolve use path \"{path}\" from {from} ({reason})")
        }
        UseOutcome::Unresolved(None) => format!("cannot resolve use path \"{path}\" from {from}"),
        _ => format!("resolved use target for \"{path}\" is outside the collected module tree"),
    }
}

fn collect_node_uses(
    ctx: &UseCtx<'_>,
    mod_nodes: &[ModNode],
    module_ids: &FxHashMap<String, String>,
    use_cfg: &FxHashMap<String, String>,
    mod_idx: usize,
    edges: &mut EdgeCollection,
) {
    let node = &mod_nodes[mod_idx];
    let Some(from) = module_ids.get(&node.id) else {
        return;
    };
    let Some(from_crate) = node
        .crate_manifest
        .as_deref()
        .and_then(|cm| ctx.crate_by_manifest.get(cm))
        .map(|c| c.id.as_str())
    else {
        return;
    };
    for raw in &node.raw_uses {
        if raw.unparsed {
            edges.add_limit(
                node.file_path.clone(),
                Some(raw.declaration_line),
                "use-unresolved",
                format!(
                    "cannot parse use declaration \"{}\" in {}",
                    raw.raw_path, node.file_path
                ),
            );
            continue;
        }
        let result =
            suffix::resolve_segments(ctx, mod_nodes, mod_idx, &raw.segments, &raw.scope_key);
        if matches!(result, UseOutcome::External) {
            continue;
        }
        let (to_opt, to_crate_opt) = resolve_edge_target(
            ctx,
            mod_nodes,
            module_ids,
            node,
            raw,
            &result,
            &mut edges.unverified,
        );
        let (Some(to), Some(to_crate)) = (to_opt, to_crate_opt) else {
            edges.add_limit(
                node.file_path.clone(),
                Some(raw.declaration_line),
                "use-unresolved",
                unresolved_detail(&result, &raw.raw_path, from),
            );
            continue;
        };
        if !edges
            .seen_uses
            .insert((from.clone(), to.clone(), raw.raw_path.clone()))
        {
            continue;
        }
        let cfg = use_cfg
            .get(&format!(
                "{from}\0{}\0{}",
                raw.declaration_line, raw.declaration_column
            ))
            .cloned();
        edges.uses.push(RustTreeUse {
            from: from.clone(),
            from_crate: from_crate.to_string(),
            to,
            to_crate,
            path: raw.raw_path.clone(),
            is_pub: if raw.is_pub { Some(true) } else { None },
            cfg,
            anchor: RustTreeAnchor {
                file: node.file_path.clone(),
                line: raw.line,
            },
        });
    }
}

fn append_unverified_limits(
    mod_nodes: &[ModNode],
    module_ids: &FxHashMap<String, String>,
    edges: &mut EdgeCollection,
) {
    let unverified = std::mem::replace(&mut edges.unverified, OrderedMap::new());
    for (node_idx, names) in unverified.iter() {
        let node = &mod_nodes[*node_idx];
        let id = module_ids
            .get(&node.id)
            .map(|s| s.as_str())
            .unwrap_or(&node.id);
        let why = if node.has_item_macro && node.has_glob_reexport {
            "item-making macro and glob re-export"
        } else if node.has_item_macro {
            "item-making macro"
        } else {
            "glob re-export"
        };
        let mut sorted: Vec<&str> = names.iter().map(|s| s.as_str()).collect();
        sorted.sort_by(|a, b| js_cmp(a, b));
        let noun = if sorted.len() == 1 { "name" } else { "names" };
        edges.add_limit(
            node.file_path.clone(),
            None,
            "use-unverified",
            format!(
                "{id}: {} {noun} not checked: {why} ({})",
                sorted.len(),
                sorted.join(", ")
            ),
        );
    }
}

pub(crate) fn collect_rust_uses(
    mod_nodes: &mut [ModNode],
    module_ids: &FxHashMap<String, String>,
    use_cfg: &FxHashMap<String, String>,
    crates: &[RustCrateInput],
    dependencies: &[RustCrateUseDependency],
) -> (Vec<RustTreeUse>, Vec<RustTreeLimit>) {
    let ctx = build_use_context(mod_nodes, crates, dependencies);
    resolve_imports(&ctx, mod_nodes);

    let mut edges = EdgeCollection::new();
    for mod_idx in 0..mod_nodes.len() {
        collect_node_uses(&ctx, mod_nodes, module_ids, use_cfg, mod_idx, &mut edges);
    }
    append_unverified_limits(mod_nodes, module_ids, &mut edges);
    (edges.uses, edges.limits)
}
