//! Port of `src/rust/{model,cargo,modules}.ts`. The graph types are in `model.rs`.
//! @feature rust-and-wgsl-analysis

use archlens_lang_rust::rust::{RustSummaryCache, collect_rust_crate_tree};
use archlens_types::Snapshot;
use indexmap::IndexMap;

use archlens_core::model::{
    RustEdge, RustEdgeChange, RustGraphData, RustGraphSide, RustModule, RustModuleChange,
    RustUseChange, RustUseEdge, rust_edge_key, rust_use_key,
};

/// Every tracked path, captured or not; without one only the captured texts are known.
fn inventory(snapshot: &Snapshot) -> Vec<String> {
    snapshot
        .inventory
        .clone()
        .unwrap_or_else(|| snapshot.files.keys().cloned().collect())
}

fn has_cargo_manifest(snapshot: &Snapshot) -> bool {
    inventory(snapshot)
        .iter()
        .any(|file| file == "Cargo.toml" || file.ends_with("/Cargo.toml"))
}

fn same_captured_revision(a: &Snapshot, b: &Snapshot) -> bool {
    let revision = |s: &Snapshot| s.revision.clone().unwrap_or_else(|| "directory".into());
    std::ptr::eq(a, b)
        || (revision(a) == revision(b) && inventory(a) == inventory(b) && a.files == b.files)
}

fn build_rust_side(
    snapshot: &Snapshot,
    cache: &RustSummaryCache,
) -> Result<Option<RustGraphSide>, String> {
    if !has_cargo_manifest(snapshot) {
        return Ok(None);
    }
    let tree = collect_rust_crate_tree(&snapshot.files, &inventory(snapshot), Some(cache))?;
    if tree.workspaces.is_empty() && tree.crates.is_empty() && tree.limits.is_empty() {
        return Ok(None);
    }
    Ok(Some(RustGraphSide {
        revision: snapshot
            .revision
            .clone()
            .unwrap_or_else(|| "directory".into()),
        workspaces: tree.workspaces,
        crates: tree
            .crates
            .into_iter()
            .map(|c| archlens_core::model::RustCrate {
                id: c.id,
                manifest: c.manifest,
                line: c.line,
                external: c.external,
            })
            .collect(),
        edges: tree
            .dependencies
            .into_iter()
            .map(|d| RustEdge {
                from: d.from,
                to: d.to,
                kind: "crate-dependency".into(),
                dependency_kind: d.dependency_kind,
                platform: d.platform,
                optional: d.optional,
                anchor: d.anchor,
            })
            .collect(),
        modules: Some(tree.modules),
        uses: Some(tree.uses),
        limits: tree.limits,
    }))
}

/// Added and modified entries in head order, then removed ones in base order. A repeated
/// key keeps its first position and its last value.
fn diff_by_key<T: Clone, C>(
    base: &[T],
    head: &[T],
    key: impl Fn(&T) -> String,
    same: impl Fn(&T, &T) -> bool,
    change: impl Fn(&str, String, Option<T>, Option<T>) -> C,
) -> Vec<C> {
    let map =
        |list: &[T]| -> IndexMap<String, T> { list.iter().map(|x| (key(x), x.clone())).collect() };
    let (before, after) = (map(base), map(head));
    let mut changes = Vec::new();
    for (k, new) in &after {
        match before.get(k) {
            None => changes.push(change("added", k.clone(), None, Some(new.clone()))),
            Some(old) if !same(old, new) => changes.push(change(
                "modified",
                k.clone(),
                Some(old.clone()),
                Some(new.clone()),
            )),
            Some(_) => {}
        }
    }
    for (k, old) in &before {
        if !after.contains_key(k) {
            changes.push(change("removed", k.clone(), Some(old.clone()), None));
        }
    }
    changes
}

fn same_optional(a: &RustEdge, b: &RustEdge) -> bool {
    let features = |e: &RustEdge| {
        e.optional.as_ref().map(|o| {
            let mut features = o.features.clone();
            features.sort();
            features
        })
    };
    features(a) == features(b)
}

fn same_module(a: &RustModule, b: &RustModule) -> bool {
    a.kind == b.kind
        && a.file == b.file
        && a.cfg.as_deref().unwrap_or("") == b.cfg.as_deref().unwrap_or("")
}

fn same_use(a: &RustUseEdge, b: &RustUseEdge) -> bool {
    a.is_pub.unwrap_or(false) == b.is_pub.unwrap_or(false)
        && a.cfg.as_deref().unwrap_or("") == b.cfg.as_deref().unwrap_or("")
}

// @topic rust-cargo-analysis
/// `None` when neither side has a Cargo manifest.
pub fn build_rust_graph(base: &Snapshot, head: &Snapshot) -> Result<Option<RustGraphData>, String> {
    if !has_cargo_manifest(base) && !has_cargo_manifest(head) {
        return Ok(None);
    }
    let cache = RustSummaryCache::new();
    if same_captured_revision(base, head) {
        let Some(side) = build_rust_side(base, &cache)? else {
            return Ok(None);
        };
        return Ok(Some(RustGraphData {
            base: Some(side.clone()),
            head: Some(side),
            changes: Vec::new(),
            module_changes: Some(Vec::new()),
            use_changes: Some(Vec::new()),
        }));
    }
    let before = build_rust_side(base, &cache)?;
    let after = build_rust_side(head, &cache)?;
    if before.is_none() && after.is_none() {
        return Ok(None);
    }
    let edges = |s: &Option<RustGraphSide>| s.as_ref().map_or(&[][..], |s| &s.edges).to_vec();
    // A side built here records both lists; a side without Cargo has nothing to compare.
    let modules = |s: &Option<RustGraphSide>| {
        s.iter()
            .flat_map(|s| &s.modules)
            .flatten()
            .cloned()
            .collect::<Vec<_>>()
    };
    let uses = |s: &Option<RustGraphSide>| {
        s.iter()
            .flat_map(|s| &s.uses)
            .flatten()
            .cloned()
            .collect::<Vec<_>>()
    };
    let changes = diff_by_key(
        &edges(&before),
        &edges(&after),
        rust_edge_key,
        same_optional,
        |change, key, base, head| RustEdgeChange {
            change: change.into(),
            key,
            base,
            head,
        },
    );
    let module_changes = diff_by_key(
        &modules(&before),
        &modules(&after),
        |m| m.id.clone(),
        same_module,
        |change, id, base, head| RustModuleChange {
            change: change.into(),
            id,
            base,
            head,
        },
    );
    let use_changes = diff_by_key(
        &uses(&before),
        &uses(&after),
        rust_use_key,
        same_use,
        |change, key, base, head| RustUseChange {
            change: change.into(),
            key,
            base,
            head,
        },
    );
    Ok(Some(RustGraphData {
        base: before,
        head: after,
        changes,
        module_changes: Some(module_changes),
        use_changes: Some(use_changes),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rust_graph_changes_name_modified_and_added_entries() {
        let side = |revision: &str, manifest: &str, lib: &str| {
            let package =
                |name: &str| format!("[package]\nname = \"{name}\"\nversion = \"0.1.0\"\n");
            let files = [
                (
                    "Cargo.toml",
                    "[workspace]\nmembers = [\"a\", \"b\"]\n".into(),
                ),
                ("a/Cargo.toml", package("a") + manifest),
                ("b/Cargo.toml", package("b")),
                ("a/src/lib.rs", lib.into()),
                ("b/src/lib.rs", "pub struct B;\npub struct C;\n".into()),
            ];
            Snapshot {
                revision: Some(revision.into()),
                files: files
                    .into_iter()
                    .map(|(k, v): (&str, String)| (k.into(), v))
                    .collect(),
                ..Default::default()
            }
        };
        let optional = "[dependencies]\nb = { path = \"../b\", optional = true }\n[features]\n";
        let base = side(
            "r1",
            &format!("{optional}x = [\"b\"]\n"),
            "mod m {}\nuse b::B;\n",
        );
        let head = side(
            "r2",
            &format!("{optional}y = [\"b\"]\n"),
            "#[cfg(test)]\nmod m {}\npub use b::B;\nuse b::C;\n",
        );
        let graph = build_rust_graph(&base, &head).unwrap().unwrap();
        let edges: Vec<_> = graph
            .changes
            .iter()
            .map(|c| (c.change.as_str(), c.key.as_str()))
            .collect();
        let modules: Vec<_> = graph
            .module_changes
            .iter()
            .flatten()
            .map(|c| (c.change.as_str(), c.id.as_str()))
            .collect();
        let uses: Vec<_> = graph
            .use_changes
            .iter()
            .flatten()
            .map(|c| (c.change.as_str(), c.key.as_str()))
            .collect();
        assert_eq!(
            edges,
            [("modified", "a > b > crate-dependency > normal > ")]
        );
        assert_eq!(modules, [("modified", "a::m")]);
        assert_eq!(
            uses,
            [("modified", "a > b > b::B"), ("added", "a > b > b::C")]
        );
    }
}
