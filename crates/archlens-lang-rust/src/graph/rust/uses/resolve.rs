use std::collections::{BTreeMap, HashSet};
use std::rc::Rc;

use indexmap::IndexMap;
use tree_sitter::Tree;

use crate::rust::cargo_facts::Cargo;
use archlens_types::EngineSnapshot;

use super::super::modules::Loaded;
use super::calls;
use super::collect;
use super::sites::{self, ModNode, RawUse, Target};
use super::targets::Context;
use super::{Resolved, UseLimit, UseSite};

pub(in crate::graph::rust) fn resolve_uses(
    snapshot: &EngineSnapshot,
    trees: &BTreeMap<String, Tree>,
    loaded: &Loaded,
    cargo: &Cargo,
) -> Resolved {
    let mut nodes = collect::build_nodes(snapshot, trees, loaded);
    let context = Context::new(&sites::views(&nodes), cargo);
    resolve_imports(&mut nodes, &context);
    let view = sites::views(&nodes);
    let calls = calls::resolve_calls(&view, &context);
    let (sites, limits) = resolve_sites(&view, &context);
    Resolved {
        calls,
        sites,
        limits,
    }
}

fn resolve_imports(nodes: &mut IndexMap<String, ModNode>, context: &Context<'_>) {
    let passes = (nodes.len() + 2).max(16);
    for _ in 0..passes {
        let mut changed = false;
        for at in 0..nodes.len() {
            for index in 0..sites::views(nodes)[at].uses().len() {
                let raw = Rc::clone(&sites::views(nodes)[at].uses()[index]);
                if raw.unparsed {
                    continue;
                }
                let resolved = context.resolve(&sites::views(nodes), at, &raw.segments, &raw.scope);
                let leaf = raw.segments.last().map(String::as_str);
                let name = raw.alias.as_deref().or_else(|| {
                    if leaf == Some("self") && matches!(resolved, Target::Module(_)) {
                        raw.segments.iter().rev().nth(1).map(String::as_str)
                    } else {
                        leaf
                    }
                });
                let Some(name) = name.filter(|name| !matches!(*name, "" | "*" | "self" | "super"))
                else {
                    continue;
                };
                changed |= sites::record_import(nodes, at, name, &raw, &resolved);
            }
        }
        if !changed {
            break;
        }
    }
}

fn resolve_sites(view: &[&ModNode], context: &Context<'_>) -> (Vec<UseSite>, Vec<UseLimit>) {
    let mut sites: IndexMap<(String, u32, u32, u32, u32), UseSite> = IndexMap::new();
    let mut limits = Vec::new();
    let mut seen_limits = HashSet::new();
    for (at, node) in view.iter().enumerate() {
        for raw in node.uses() {
            let (site, limit) = resolve_site(node, at, raw, view, context);
            if let Some(limit) = limit
                && seen_limits.insert((limit.file.clone(), limit.line, limit.detail.clone()))
            {
                limits.push(limit);
            }
            let span = raw.span;
            let key = (
                node.file().to_string(),
                span.line,
                span.column,
                span.end_line,
                span.end_column,
            );
            match sites.entry(key) {
                indexmap::map::Entry::Vacant(entry) => {
                    entry.insert(site);
                }
                indexmap::map::Entry::Occupied(mut entry) => {
                    let existing = entry.get_mut();
                    let in_cfg_test = existing.in_cfg_test && site.in_cfg_test;
                    if existing.resolution == "unresolved" && site.resolution != "unresolved" {
                        *existing = site;
                    }
                    existing.in_cfg_test = in_cfg_test;
                }
            }
        }
    }
    (sites.into_values().collect(), limits)
}

fn resolve_site(
    node: &ModNode,
    at: usize,
    raw: &RawUse,
    view: &[&ModNode],
    context: &Context<'_>,
) -> (UseSite, Option<UseLimit>) {
    let mut site = UseSite {
        file: node.file().to_string(),
        span: raw.span,
        declaration: raw.declaration,
        in_cfg_test: raw.in_cfg_test || node.all_reachable_via_cfg_test(),
        re_export: raw.public,
        alias: raw.alias.clone(),
        raw_path: raw.raw_path.clone(),
        specifier: raw.specifier.clone(),
        resolution: "unparsed",
        crate_name: None,
        target_file: None,
        target_name: None,
    };
    let mut limit = None;
    if raw.unparsed {
        limit = Some(format!(
            "cannot parse use declaration \"{}\" in {}",
            raw.raw_path,
            node.file()
        ));
    } else {
        let resolved = context.resolve(view, at, &raw.segments, &raw.scope);
        let (target, name) = match resolved {
            Target::External => {
                site.resolution = "external";
                let first =
                    usize::from(raw.segments.first().is_some_and(|segment| segment == "::"));
                site.crate_name = raw.segments.get(first).cloned();
                (None, None)
            }
            Target::Unresolved(reason) => {
                site.resolution = "unresolved";
                let reason = reason.map_or_else(String::new, |reason| format!(" ({reason})"));
                limit = Some(format!(
                    "cannot resolve use path \"{}\" from {}{reason}",
                    raw.raw_path,
                    node.file()
                ));
                (None, None)
            }
            Target::Module(target) => {
                site.resolution = "local";
                (Some(target), None)
            }
            Target::Item { name, target } => {
                site.resolution = "local";
                (Some(target), Some(name))
            }
            Target::Unverified { name, target } => {
                site.resolution = "unverified";
                (Some(target), Some(name))
            }
        };
        if let Some(target) = target {
            let target = view[target];
            site.crate_name = target
                .crate_manifest()
                .and_then(|manifest| context.crate_id(manifest))
                .map(str::to_string);
            site.target_file = Some(target.file().to_string());
            site.target_name = name;
        }
    }
    let limit = limit.map(|detail| UseLimit {
        file: node.file().to_string(),
        line: raw.declaration.0,
        detail,
    });
    (site, limit)
}
