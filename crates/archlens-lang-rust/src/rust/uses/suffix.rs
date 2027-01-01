use rustc_hash::FxHashSet;

use crate::rust::modules::ModNode;

use super::prefix::{self, PrefixOutcome};
use super::{UseCtx, UseOutcome};

fn resolve_imported_origin(
    mod_nodes: &[ModNode],
    start_mod: usize,
    start_name: &str,
) -> Option<(usize, String, bool)> {
    let mut cur = start_mod;
    let mut name = start_name.to_string();
    let mut seen: FxHashSet<(usize, String)> = FxHashSet::default();
    loop {
        if !seen.insert((cur, name.clone())) {
            return None;
        }
        let node = &mod_nodes[cur];
        if node.local_decls.contains(&name) {
            return Some((cur, name, false));
        }
        let imp = node.imported_symbols.get(&name)?;
        if imp.is_module {
            return None;
        }
        let next = imp.target_id;
        if imp.unverified {
            return Some((next, imp.item_name.clone().unwrap_or(name), true));
        }
        cur = next;
        name = imp.item_name.clone().unwrap_or(name);
    }
}

fn check_enum_suffix(
    mod_nodes: &[ModNode],
    origin: usize,
    enum_name: &str,
    exported_name: &str,
    rest: &[&str],
    target: usize,
) -> UseOutcome {
    match mod_nodes[origin].enum_variants.get(enum_name) {
        Some(variants) if rest.len() == 2 && (rest[1] == "*" || variants.contains(rest[1])) => {
            UseOutcome::Local {
                target,
                is_module_target: false,
                item_name: Some(exported_name.to_string()),
            }
        }
        Some(_) => UseOutcome::Unresolved(Some(format!(
            "{} is not a variant of enum {enum_name}",
            rest[1..].join("::")
        ))),
        None => UseOutcome::Unresolved(Some(format!(
            "{} is not a known module or enum",
            rest.join("::")
        ))),
    }
}

fn check_item_suffix(
    ctx: &UseCtx<'_>,
    mod_nodes: &[ModNode],
    current: usize,
    raw: &[&str],
) -> UseOutcome {
    let rest = if raw.len() >= 2 && raw.last() == Some(&"self") {
        &raw[..raw.len() - 1]
    } else {
        raw
    };
    let Some(&symbol) = rest.first() else {
        return UseOutcome::Local {
            target: current,
            is_module_target: true,
            item_name: None,
        };
    };
    let node = &mod_nodes[current];
    if node.local_decls.contains(symbol) {
        return if rest.len() == 1 {
            UseOutcome::Local {
                target: current,
                is_module_target: false,
                item_name: Some(symbol.to_string()),
            }
        } else {
            check_enum_suffix(mod_nodes, current, symbol, symbol, rest, current)
        };
    }
    if node.parent.is_none()
        && ctx
            .root_macros
            .get(&current)
            .is_some_and(|s| s.contains(symbol))
    {
        return if rest.len() == 1 {
            UseOutcome::Local {
                target: current,
                is_module_target: false,
                item_name: Some(symbol.to_string()),
            }
        } else {
            UseOutcome::Unresolved(None)
        };
    }
    if node.imported_symbols.contains_key(symbol) {
        if rest.len() == 1 {
            return UseOutcome::Local {
                target: current,
                is_module_target: false,
                item_name: Some(symbol.to_string()),
            };
        }
        return match resolve_imported_origin(mod_nodes, current, symbol) {
            Some((origin, item_name, true)) => UseOutcome::Unverified {
                module_id: origin,
                name: item_name,
                target: current,
            },
            Some((origin, item_name, false)) => {
                check_enum_suffix(mod_nodes, origin, &item_name, symbol, rest, current)
            }
            None => UseOutcome::Unresolved(None),
        };
    }
    if node.reexported_external_items.contains(symbol) {
        return UseOutcome::Local {
            target: current,
            is_module_target: false,
            item_name: Some(symbol.to_string()),
        };
    }
    if node.has_glob_reexport || node.has_item_macro {
        return UseOutcome::Unverified {
            module_id: current,
            name: symbol.to_string(),
            target: current,
        };
    }
    UseOutcome::Unresolved(Some(format!("{symbol} is not a known module or item")))
}

pub(super) fn resolve_segments(
    ctx: &UseCtx<'_>,
    mod_nodes: &[ModNode],
    mod_idx: usize,
    segs: &[String],
    scope_key: &str,
) -> UseOutcome {
    match prefix::resolve_module_prefix(ctx, mod_nodes, mod_idx, segs, scope_key) {
        PrefixOutcome::Outcome(outcome) => outcome,
        PrefixOutcome::ImportedItem {
            target,
            name,
            unverified,
            rem_start,
            clean_is_rooted,
        } => {
            let clean = if clean_is_rooted { &segs[1..] } else { segs };
            let rem = &clean[rem_start..];
            if unverified && rem.len() == 1 {
                return UseOutcome::Unverified {
                    module_id: target,
                    name,
                    target,
                };
            }
            let mut raw: Vec<&str> = Vec::with_capacity(rem.len());
            raw.push(name.as_str());
            for s in rem.iter().skip(1) {
                raw.push(s.as_str());
            }
            check_item_suffix(ctx, mod_nodes, target, &raw)
        }
        PrefixOutcome::Module {
            current,
            rem_start,
            clean_is_rooted,
        } => {
            let clean = if clean_is_rooted { &segs[1..] } else { segs };
            let raw: Vec<&str> = clean[rem_start..].iter().map(|s| s.as_str()).collect();
            check_item_suffix(ctx, mod_nodes, current, &raw)
        }
    }
}
