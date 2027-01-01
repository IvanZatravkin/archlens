use crate::rust::modules::{ImportedSymbol, ModNode};

use super::{UseCtx, UseOutcome};

pub(super) enum PrefixOutcome {
    Outcome(UseOutcome),
    Module {
        current: usize,
        rem_start: usize,
        clean_is_rooted: bool,
    },
    ImportedItem {
        target: usize,
        name: String,
        unverified: bool,
        rem_start: usize,
        clean_is_rooted: bool,
    },
}

fn is_builtin_crate(name: &str) -> bool {
    matches!(name, "std" | "core" | "alloc" | "proc_macro" | "test")
}

fn crate_ident(id: &str) -> String {
    id.replace('-', "_")
}

fn scoped_import<'a>(
    mod_node: &'a ModNode,
    name: &str,
    scope_key: &str,
) -> Option<&'a ImportedSymbol> {
    let mut scope = scope_key;
    loop {
        if let Some(m) = mod_node.scoped_imported_symbols.get(scope)
            && let Some(imp) = m.get(name)
        {
            return Some(imp);
        }
        let Some((rest, col)) = scope.rsplit_once(':') else {
            break;
        };
        if col.is_empty() || !col.bytes().all(|b| b.is_ascii_digit()) {
            break;
        }
        let Some((parent, row)) = rest.rsplit_once(':') else {
            break;
        };
        if row.is_empty() || !row.bytes().all(|b| b.is_ascii_digit()) {
            break;
        }
        scope = parent;
    }
    mod_node.imported_symbols.get(name)
}

fn is_ancestor(mod_nodes: &[ModNode], ancestor: usize, mut current: usize) -> bool {
    loop {
        if current == ancestor {
            return true;
        }
        match mod_nodes[current].parent {
            Some(p) => current = p,
            None => return false,
        }
    }
}

fn resolve_initial_prefix(
    ctx: &UseCtx<'_>,
    mod_nodes: &[ModNode],
    mod_idx: usize,
    clean: &[String],
    first: &str,
    leading_root: bool,
    scope_key: &str,
) -> PrefixOutcome {
    let node = &mod_nodes[mod_idx];
    let crate_input = node
        .crate_manifest
        .as_deref()
        .and_then(|cm| ctx.crate_by_manifest.get(cm).copied());
    let mut idx = 1usize;
    let cur: usize;
    if !leading_root && first == "crate" {
        cur = node.root_idx;
    } else if !leading_root && first == "self" {
        cur = mod_idx;
    } else if !leading_root && first == "super" {
        let mut p = node.parent;
        while idx < clean.len() && clean[idx] == "super" {
            p = p.and_then(|i| mod_nodes[i].parent);
            idx += 1;
        }
        match p {
            Some(pi) => cur = pi,
            None => return PrefixOutcome::Outcome(UseOutcome::Unresolved(None)),
        }
    } else if !leading_root && node.children.contains_key(first) {
        cur = *node.children.get(first).unwrap();
    } else if !leading_root && node.unmodelled_children.contains_key(first) {
        return PrefixOutcome::Outcome(UseOutcome::Unresolved(Some(
            node.unmodelled_children[first].clone(),
        )));
    } else if crate_input.is_some_and(|c| {
        first == crate_ident(&c.name) && ctx.lib_root_by_manifest.contains_key(c.manifest.as_str())
    }) {
        cur = ctx.lib_root_by_manifest[crate_input.unwrap().manifest.as_str()];
    } else if let Some(dep) = node.crate_manifest.as_deref().and_then(|cm| {
        ctx.dependencies
            .iter()
            .find(|d| d.from_manifest == cm && d.alias == first)
    }) {
        let target = ctx
            .lib_root_by_manifest
            .get(dep.to_manifest.as_str())
            .copied()
            .or_else(|| {
                mod_nodes.iter().position(|mn| {
                    mn.crate_manifest.as_deref() == Some(dep.to_manifest.as_str())
                        && mn.parent.is_none()
                })
            });
        match target {
            Some(t) => cur = t,
            None => return PrefixOutcome::Outcome(UseOutcome::Unresolved(None)),
        }
    } else if crate_input.is_some_and(|c| matches!(c.dep_idents.get(first), Some(None)))
        || is_builtin_crate(first)
    {
        return PrefixOutcome::Outcome(UseOutcome::External);
    } else if let Some(imp) = if !leading_root {
        scoped_import(node, first, scope_key)
    } else {
        None
    } {
        if !imp.is_module {
            return PrefixOutcome::ImportedItem {
                target: imp.target_id,
                name: imp.item_name.clone().unwrap_or_else(|| first.to_string()),
                unverified: imp.unverified,
                rem_start: 0,
                clean_is_rooted: leading_root,
            };
        }
        cur = imp.target_id;
    } else if !leading_root && node.local_decls.contains(first) {
        return PrefixOutcome::Module {
            current: mod_idx,
            rem_start: 0,
            clean_is_rooted: leading_root,
        };
    } else {
        return PrefixOutcome::Outcome(UseOutcome::Unresolved(None));
    }
    PrefixOutcome::Module {
        current: cur,
        rem_start: idx,
        clean_is_rooted: leading_root,
    }
}

pub(super) fn resolve_module_prefix(
    ctx: &UseCtx<'_>,
    mod_nodes: &[ModNode],
    mod_idx: usize,
    segs: &[String],
    scope_key: &str,
) -> PrefixOutcome {
    let leading_root = segs.first().map(|s| s.as_str()) == Some("::");
    let clean = if leading_root { &segs[1..] } else { segs };
    let Some(first) = clean.first().map(|s| s.as_str()) else {
        return PrefixOutcome::Outcome(UseOutcome::Unresolved(None));
    };
    let (mut current, mut idx) = match resolve_initial_prefix(
        ctx,
        mod_nodes,
        mod_idx,
        clean,
        first,
        leading_root,
        scope_key,
    ) {
        PrefixOutcome::Module {
            current, rem_start, ..
        } => (current, rem_start),
        outcome => return outcome,
    };
    while idx < clean.len() {
        let seg = clean[idx].as_str();
        if seg == "self" || seg == "*" {
            idx += 1;
            continue;
        }
        let cur_node = &mod_nodes[current];
        let next_child = cur_node
            .children
            .get(seg)
            .copied()
            .or_else(|| cur_node.reexported_modules.get(seg).copied());
        let next = match next_child {
            Some(c) => c,
            None => {
                if let Some(reason) = cur_node.unmodelled_children.get(seg) {
                    return PrefixOutcome::Outcome(UseOutcome::Unresolved(Some(reason.clone())));
                }
                let Some(imported) = cur_node.imported_symbols.get(seg) else {
                    break;
                };
                if !imported.is_module {
                    break;
                }
                if is_ancestor(mod_nodes, current, mod_idx) {
                    imported.target_id
                } else {
                    return PrefixOutcome::Outcome(UseOutcome::Unresolved(None));
                }
            }
        };
        current = next;
        idx += 1;
    }
    PrefixOutcome::Module {
        current,
        rem_start: idx,
        clean_is_rooted: leading_root,
    }
}
