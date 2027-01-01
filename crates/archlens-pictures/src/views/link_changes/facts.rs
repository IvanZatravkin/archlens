mod layers;
mod links;

use crate::facts::{Context, FolderKey, build_context, folder_of, is_type_kind, steps};
use archlens_core::model::{NodeDelta, ReviewViewsData};
use archlens_core::workspace::folders::{DEFAULT_FOLDER_DEPTH, FolderResolver};
use indexmap::IndexMap;

use super::types::{ChangedEdgeFact, EDGE_KINDS, LinkChangesFacts, LinkChangesOptions};

struct CollectedLinkEdges {
    base_total: IndexMap<FolderKey, u64>,
    head_total: IndexMap<FolderKey, u64>,
    base_runtime: IndexMap<FolderKey, u64>,
    head_runtime: IndexMap<FolderKey, u64>,
    changed_edges: Vec<ChangedEdgeFact>,
    retained_unchanged: u64,
}

fn collect_link_edges(
    data: &ReviewViewsData,
    context: &mut Context<'_>,
    folders: &FolderResolver,
) -> CollectedLinkEdges {
    let mut base_total: IndexMap<FolderKey, u64> = IndexMap::new();
    let mut head_total: IndexMap<FolderKey, u64> = IndexMap::new();
    let mut base_runtime: IndexMap<FolderKey, u64> = IndexMap::new();
    let mut head_runtime: IndexMap<FolderKey, u64> = IndexMap::new();
    let mut changed_edges: Vec<ChangedEdgeFact> = Vec::new();
    let mut retained_unchanged: u64 = 0;

    for e in &data.review.edges {
        let (Some(&source), Some(&target)) = (
            context.node_by_id.get(e.edge.source.as_str()),
            context.node_by_id.get(e.edge.target.as_str()),
        ) else {
            continue;
        };
        if !context.is_prod_node(source) || !context.is_prod_node(target) {
            continue;
        }
        let source_folder = folder_of(folders, context.canon_path(&source.node.file));
        let target_folder = folder_of(folders, context.canon_path(&target.node.file));
        if source_folder == target_folder {
            continue;
        }
        context.ensure_folder(&source_folder);
        context.ensure_folder(&target_folder);
        let key = (source_folder.clone(), target_folder.clone());
        if let Some(before) = &e.before {
            *base_total.entry(key.clone()).or_default() += 1;
            if !is_type_kind(&before.kind) {
                *base_runtime.entry(key.clone()).or_default() += 1;
            }
        }
        if let Some(after) = &e.after {
            *head_total.entry(key.clone()).or_default() += 1;
            if !is_type_kind(&after.kind) {
                *head_runtime.entry(key.clone()).or_default() += 1;
            }
        }
        if e.status == "unchanged" {
            retained_unchanged += 1;
            continue;
        }
        let evidence = e
            .after
            .as_ref()
            .and_then(|a| a.evidence.first())
            .or_else(|| e.before.as_ref().and_then(|b| b.evidence.first()))
            .unwrap_or_else(|| {
                let side = source.after.as_ref().or(source.before.as_ref());
                &side.unwrap_or(&source.node).location
            });
        let side = target.after.as_ref().or(target.before.as_ref());
        let destination = &side.unwrap_or(&target.node).location;
        let mut flags: Vec<String> = Vec::new();
        if let Some(changes) = &e.changes {
            if !changes.topology.is_empty() && changes.topology != "retained" {
                flags.push(changes.topology.clone());
            }
            for (flag, set) in [
                ("contract", changes.contract == Some(true)),
                ("route", changes.route),
                ("usage", changes.usage),
                ("context", changes.context),
            ] {
                if set {
                    flags.push(flag.to_string());
                }
            }
        }
        let symbol = |n: &NodeDelta| {
            if n.node.kind == "file" {
                "(file)".to_string()
            } else {
                n.node.qualified_name.clone()
            }
        };
        changed_edges.push(ChangedEdgeFact {
            src_folder: source_folder,
            dst_folder: target_folder,
            status: e.status.clone(),
            kind: e.edge.kind.clone(),
            runtime: !is_type_kind(&e.edge.kind),
            flags,
            before_sites: e.changes.as_ref().map_or(0, |c| c.before_sites as u64),
            after_sites: e.changes.as_ref().map_or(0, |c| c.after_sites as u64),
            src_sym: symbol(source),
            dst_sym: symbol(target),
            file: evidence.file.clone(),
            line: evidence.line,
            dst_file: destination.file.clone(),
            dst_line: destination.line,
        });
    }

    CollectedLinkEdges {
        base_total,
        head_total,
        base_runtime,
        head_runtime,
        changed_edges,
        retained_unchanged,
    }
}

/// By default only folders with link changes are listed and drawn, as `quiet-changes` does;
/// `all_folders` keeps every production folder.
pub fn build_link_changes_facts(
    data: &ReviewViewsData,
    options: LinkChangesOptions,
    folders: &FolderResolver,
) -> LinkChangesFacts {
    let mut context = build_context(data, folders);
    let CollectedLinkEdges {
        base_total,
        head_total,
        base_runtime,
        head_runtime,
        mut changed_edges,
        retained_unchanged,
    } = collect_link_edges(data, &mut context, folders);
    let (ordered, tier) = layers::folder_layers(&context, &head_total, &base_total);
    let (folder_rows, pairs, bipartite, total_folders) = links::aggregate_links(
        &context,
        &mut changed_edges,
        &ordered,
        &tier,
        &base_runtime,
        &head_runtime,
        options.all_folders,
    );

    let of_every = if folder_rows.len() == total_folders {
        String::new()
    } else {
        format!(" of {total_folders}")
    };
    let filtered = if options.all_folders {
        ""
    } else {
        "; only folders with link changes"
    };
    let notes = vec![
        format!(
            "Population: {}{of_every} depth-{DEFAULT_FOLDER_DEPTH} production folders (code category, test=false, generated=false{filtered}).",
            folder_rows.len()
        ),
        format!(
            "Links: {} changed cross-folder edges across {} directed folder pairs ({retained_unchanged} retained unchanged).",
            changed_edges.len(),
            pairs.len()
        ),
    ];

    let audit = context.capture_audit;
    LinkChangesFacts {
        view: "RV1".to_string(),
        base_revision: audit.base_revision.clone(),
        head_revision: audit.head_revision.clone(),
        commits_count: audit.commits_count,
        folder_depth: DEFAULT_FOLDER_DEPTH,
        total_folders: total_folders as u64,
        capture_audit: audit,
        edge_kinds: EDGE_KINDS.map(String::from).to_vec(),
        steps: steps(&links::RV1_STEPS),
        notes,
        folders: folder_rows,
        pairs,
        bipartite,
        edges: changed_edges,
    }
}
