//! Mirrors `src/pictures/facts.ts`.
//!
//! Folder labels depend on the order in which paths are first asked about, so every `folder_of`
//! call here happens in the order TypeScript makes it.

use crate::model::{BucketStep, CaptureAudit};
pub use archlens_core::js::cmp_ci;
use archlens_core::js::{js_cmp, to_lower_case, utf16_slice};
use archlens_core::model::{NodeDelta, ReviewViewsData};
use archlens_core::util::{DEFAULT_GENERATED, DEFAULT_TESTS, glob, is_source};
use archlens_core::workspace::folders::{DEFAULT_FOLDER_DEPTH, FolderResolver};
use indexmap::IndexMap;
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

pub(crate) fn is_type_kind(kind: &str) -> bool {
    matches!(kind, "type-import" | "type-reference")
}

pub fn cmp_str(a: &str, b: &str) -> Ordering {
    js_cmp(a, b)
}

pub(crate) fn cmp_lower(a: &str, b: &str) -> Ordering {
    cmp_str(&to_lower_case(a), &to_lower_case(b))
}

pub(crate) fn area_of(folder: &str) -> &str {
    folder.split('/').next().unwrap_or(folder)
}

pub(crate) fn short_revision(revision: &str) -> String {
    utf16_slice(revision, 0, Some(9))
}

pub(crate) fn steps(table: &[(&str, u64)]) -> Vec<BucketStep> {
    table
        .iter()
        .map(|&(bucket, min)| BucketStep {
            bucket: bucket.to_string(),
            min,
        })
        .collect()
}

pub(crate) fn folder_of(folders: &FolderResolver, file: &str) -> String {
    folders.folder_of(file, DEFAULT_FOLDER_DEPTH)
}

#[derive(Default)]
pub(crate) struct FolderMeta {
    pub(crate) base_files: u64,
    pub(crate) head_files: u64,
    pub(crate) changed_files: u64,
    pub(crate) changed_lines: u64,
    pub(crate) modified_decls: u64,
}

pub(crate) struct Context<'a> {
    pub(crate) capture_audit: CaptureAudit,
    rename_old_to_new: HashMap<&'a str, &'a str>,
    prod_canon_paths: HashSet<&'a str>,
    known_paths: HashSet<&'a str>,
    pub(crate) head_prod_files: IndexMap<&'a str, u64>,
    pub(crate) folder_meta: IndexMap<String, FolderMeta>,
    pub(crate) node_by_id: HashMap<&'a str, &'a NodeDelta>,
    pub(crate) children_by_owner: HashMap<&'a str, Vec<&'a NodeDelta>>,
}

impl<'a> Context<'a> {
    pub(crate) fn canon_path<'p>(&self, path: &'p str) -> &'p str
    where
        'a: 'p,
    {
        self.rename_old_to_new.get(path).copied().unwrap_or(path)
    }

    pub(crate) fn is_prod_node(&self, n: &NodeDelta) -> bool {
        self.prod_canon_paths
            .contains(self.canon_path(&n.node.file))
            && !n.node.test
            && !n.node.generated
    }

    pub(crate) fn is_history_prod_path(&self, p: &str) -> bool {
        self.prod_canon_paths.contains(self.canon_path(p))
            || (!self.known_paths.contains(p)
                && is_source(p)
                && !DEFAULT_TESTS.iter().any(|pattern| glob(pattern, p))
                && !DEFAULT_GENERATED.iter().any(|pattern| glob(pattern, p)))
    }

    pub(crate) fn ensure_folder(&mut self, folder: &str) -> &mut FolderMeta {
        if !self.folder_meta.contains_key(folder) {
            self.folder_meta
                .insert(folder.to_string(), FolderMeta::default());
        }
        &mut self.folder_meta[folder]
    }
}

pub(crate) fn build_context<'a>(
    data: &'a ReviewViewsData,
    folders: &FolderResolver,
) -> Context<'a> {
    let review = &data.review;
    let head_category: HashMap<&str, &str> = data
        .artifacts
        .iter()
        .map(|a| (a.path.as_str(), a.category.as_str()))
        .collect();
    let base_category: HashMap<&str, &str> = data
        .artifacts
        .iter()
        .map(|a| {
            let path = a.previous_path.as_ref().unwrap_or(&a.path);
            (path.as_str(), a.category.as_str())
        })
        .collect();
    let decisions = data.decisions.as_ref();
    let execution = data.execution.as_ref();
    let mut context = Context {
        capture_audit: CaptureAudit {
            schema_version: data.schema_version,
            title: data.title.clone(),
            base_revision: review.base.revision.clone(),
            head_revision: review.head.revision.clone(),
            commits_count: data.history.as_ref().map_or(0, |h| h.events.len() as u64),
            files_total: review.files.len() as u64,
            nodes_total: review.nodes.len() as u64,
            edges_total: review.edges.len() as u64,
            findings_total: review.findings.len() as u64,
            decisions_present: decisions.is_some(),
            decisions_base_functions: decisions.map_or(0, |d| d.base.functions.len() as u64),
            decisions_base_calls: decisions.map_or(0, |d| d.base.calls.len() as u64),
            decisions_head_functions: decisions.map_or(0, |d| d.head.functions.len() as u64),
            decisions_head_calls: decisions.map_or(0, |d| d.head.calls.len() as u64),
            execution_present: execution.is_some(),
            execution_base_procedures: execution.map_or(0, |e| e.base.procedures.len() as u64),
            execution_head_procedures: execution.map_or(0, |e| e.head.procedures.len() as u64),
        },
        rename_old_to_new: HashMap::new(),
        prod_canon_paths: HashSet::new(),
        known_paths: HashSet::new(),
        head_prod_files: IndexMap::new(),
        folder_meta: IndexMap::new(),
        node_by_id: review
            .nodes
            .iter()
            .map(|n| (n.node.id.as_str(), n))
            .collect(),
        children_by_owner: HashMap::new(),
    };
    for f in &review.files {
        if let Some(previous) = f.previous_path.as_deref()
            && !previous.is_empty()
            && previous != f.path
        {
            context.rename_old_to_new.insert(previous, &f.path);
        }
    }

    for f in &review.files {
        context.known_paths.insert(&f.path);
        if let Some(previous) = f.previous_path.as_deref()
            && !previous.is_empty()
        {
            context.known_paths.insert(previous);
        }
        let base_ok = f.before.as_ref().is_some_and(|b| {
            base_category.get(b.path.as_str()) == Some(&"code") && !b.test && !b.generated
        });
        let head_ok = f.after.as_ref().is_some_and(|a| {
            head_category.get(a.path.as_str()) == Some(&"code") && !a.test && !a.generated
        });
        if (base_ok && !head_ok && f.after.is_some())
            || (!head_ok && !(base_ok && f.after.is_none()))
        {
            continue;
        }
        context.prod_canon_paths.insert(&f.path);
        let head_after = f.after.as_ref().filter(|_| head_ok);
        if let Some(after) = head_after {
            context
                .head_prod_files
                .insert(&after.path, u64::from(after.lines));
        }
        let meta = context.ensure_folder(&folder_of(folders, &f.path));
        if base_ok {
            meta.base_files += 1;
        }
        if head_after.is_some() {
            meta.head_files += 1;
        }
        if f.status != "unchanged" && !f.formatting_only {
            meta.changed_files += 1;
            let side = f.after.as_ref().or(f.before.as_ref());
            meta.changed_lines += side.map_or(0, |s| u64::from(s.lines));
        }
    }

    for n in &review.nodes {
        if let Some(owner) = n.node.owner_id.as_deref()
            && !owner.is_empty()
        {
            context.children_by_owner.entry(owner).or_default().push(n);
        }
        if context.is_prod_node(n) && n.node.kind != "file" && n.status != "unchanged" {
            let folder = folder_of(folders, context.canon_path(&n.node.file));
            context.ensure_folder(&folder).modified_decls += 1;
        }
    }
    context
}

pub(crate) type FolderKey = (String, String);
