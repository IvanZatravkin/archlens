use std::collections::BTreeMap;

use indexmap::IndexSet;
use regex::Regex;
use rustc_hash::{FxBuildHasher, FxHashMap, FxHashSet};

use super::super::cargo::{
    Manifest, TomlVal, dir_of, is_manifest, member_glob, parse_manifest, posix_join,
};
use super::super::cargo_facts::lint_limits;
use crate::rust::types::OrderedMap;
use archlens_engine::snapshot::{js_cmp, js_locale_cmp};
use archlens_types::rust::{RustTreeLimit, RustTreeWorkspace};

pub(super) struct Workspace<'a> {
    pub(super) paths: Vec<&'a str>,
    pub(super) inventory_set: FxHashSet<&'a str>,
    pub(super) manifest_path_set: FxHashSet<String>,
    pub(super) manifests: OrderedMap<String, Manifest>,
    pub(super) prepared: Vec<PreparedCrate>,
    pub(super) limits: Vec<RustTreeLimit>,
}

pub(super) struct PreparedCrate {
    pub(super) id: String,
    pub(super) package_name: String,
    pub(super) manifest: String,
    pub(super) workspace_manifest: Option<String>,
    pub(super) line: u32,
    pub(super) external: u32,
    pub(super) directory: String,
    pub(super) lib_root: Option<String>,
    pub(super) dep_idents: FxHashMap<String, Option<String>>,
}

pub(super) fn collect_workspace<'a>(
    files: &'a BTreeMap<String, String>,
    inventory: &'a [String],
) -> Result<Workspace<'a>, String> {
    let (paths, inventory_set) = collect_paths(files, inventory);
    let mut limits = Vec::new();
    let (manifest_paths, manifest_path_set, manifests) =
        collect_manifests(files, &paths, &mut limits);
    let groups = collect_groups(&manifest_paths, &manifest_path_set, &manifests, &mut limits)?;
    let prepared = prepare_crates(&groups, &manifests, &mut limits);

    Ok(Workspace {
        paths,
        inventory_set,
        manifest_path_set,
        manifests,
        prepared,
        limits,
    })
}

struct WorkspaceGroup {
    root: Option<String>,
    members: Vec<String>,
}

fn collect_paths<'a>(
    files: &'a BTreeMap<String, String>,
    inventory: &'a [String],
) -> (Vec<&'a str>, FxHashSet<&'a str>) {
    let mut path_set: FxHashSet<&str> = FxHashSet::default();
    for path in inventory {
        path_set.insert(path.as_str());
    }
    for path in files.keys() {
        path_set.insert(path.as_str());
    }
    let mut paths: Vec<&str> = path_set.into_iter().collect();
    paths.sort_by(|a, b| js_cmp(a, b));
    let inventory_set: FxHashSet<&str> = paths.iter().copied().collect();
    (paths, inventory_set)
}

fn collect_manifests(
    files: &BTreeMap<String, String>,
    paths: &[&str],
    limits: &mut Vec<RustTreeLimit>,
) -> (Vec<String>, FxHashSet<String>, OrderedMap<String, Manifest>) {
    let mut manifest_paths: Vec<String> = files
        .keys()
        .filter(|file| is_manifest(file))
        .cloned()
        .collect();
    manifest_paths.sort_by(|a, b| js_cmp(a, b));
    let mut manifest_path_set: FxHashSet<String> = manifest_paths.iter().cloned().collect();
    let mut manifests: OrderedMap<String, Manifest> = OrderedMap::new();
    let mut uncaptured_manifests: FxHashSet<String> = FxHashSet::default();

    for file in &manifest_paths {
        if let Some(text) = files.get(file)
            && let Some(manifest) = parse_manifest(file, text, limits)
        {
            manifests.insert(file.clone(), manifest);
        }
    }
    for &file in paths {
        if is_manifest(file)
            && !files.contains_key(file)
            && uncaptured_manifests.insert(file.to_string())
        {
            let owned = file.to_string();
            manifest_path_set.insert(owned.clone());
            manifest_paths.push(owned.clone());
            limits.push(RustTreeLimit {
                kind: "manifest-uncaptured".to_string(),
                file: owned,
                line: None,
                detail: "Cargo manifest was not captured (not-selected)".to_string(),
            });
        }
    }

    (manifest_paths, manifest_path_set, manifests)
}

fn collect_groups(
    manifest_paths: &[String],
    manifest_path_set: &FxHashSet<String>,
    manifests: &OrderedMap<String, Manifest>,
    limits: &mut Vec<RustTreeLimit>,
) -> Result<Vec<WorkspaceGroup>, String> {
    let mut ws_root_files: Vec<String> = manifests
        .values()
        .filter(|manifest| {
            manifest
                .doc
                .get("workspace")
                .and_then(|value| value.as_table())
                .is_some()
        })
        .map(|manifest| manifest.file.clone())
        .collect();
    ws_root_files.sort_by(|a, b| js_locale_cmp(a, b));

    let ws_dirs: FxHashSet<&str> = ws_root_files.iter().map(|file| dir_of(file)).collect();
    let mut claimed: FxHashSet<String> = FxHashSet::default();
    let mut excluded: FxHashSet<String> = FxHashSet::default();
    let mut groups: Vec<WorkspaceGroup> = Vec::new();

    for root_file in &ws_root_files {
        let root = manifests
            .get(root_file)
            .expect("workspace root manifest exists");
        let ws = root
            .doc
            .get("workspace")
            .and_then(|value| value.as_table())
            .unwrap();
        let patterns: Vec<String> = ws
            .get("members")
            .and_then(|value| value.as_array())
            .map(|array| array.iter().map(|value| value.to_js_string()).collect())
            .unwrap_or_default();
        let excludes: Vec<Regex> = ws
            .get("exclude")
            .and_then(|value| value.as_array())
            .map(|array| {
                array
                    .iter()
                    .map(|value| member_glob(&posix_join(dir_of(root_file), &value.to_js_string())))
                    .collect::<Result<_, _>>()
            })
            .transpose()?
            .unwrap_or_default();
        let mut excluded_from_root: FxHashSet<&str> = FxHashSet::default();
        for file in manifest_path_set {
            let dir = dir_of(file);
            let dir_entry = format!("{dir}/entry");
            if excludes
                .iter()
                .any(|re| re.is_match(dir) || re.is_match(&dir_entry))
            {
                excluded_from_root.insert(file.as_str());
                excluded.insert(file.clone());
            }
        }
        let mut member_files: IndexSet<String, FxBuildHasher> =
            IndexSet::with_hasher(FxBuildHasher);
        if root
            .doc
            .get("package")
            .and_then(|value| value.as_table())
            .is_some()
        {
            member_files.insert(root_file.clone());
            claimed.insert(root_file.clone());
        }
        for pattern in &patterns {
            let member_dir = posix_join(dir_of(root_file), pattern);
            let matcher = member_glob(&if member_dir.is_empty() {
                "Cargo.toml".to_string()
            } else {
                format!("{member_dir}/Cargo.toml")
            })?;
            let mut hits: Vec<String> = Vec::new();
            for file in manifest_paths {
                if file != root_file && ws_dirs.contains(dir_of(file)) {
                    continue;
                }
                if matcher.is_match(file) && !excluded_from_root.contains(file.as_str()) {
                    hits.push(file.clone());
                }
            }
            if hits.is_empty() {
                limits.push(RustTreeLimit {
                    kind: "member-missing".to_string(),
                    file: root_file.clone(),
                    line: root.line_of(&["workspace", "members"]),
                    detail: format!("member \"{pattern}\" matches no captured Cargo.toml"),
                });
            }
            for file in hits {
                if claimed.insert(file.clone()) {
                    member_files.insert(file);
                }
            }
        }
        let members: Vec<String> = member_files
            .into_iter()
            .filter(|file| manifests.contains_key(file))
            .collect();
        groups.push(WorkspaceGroup {
            root: Some(root_file.clone()),
            members,
        });
    }
    for (file, manifest) in manifests.iter() {
        if manifest
            .doc
            .get("package")
            .and_then(|value| value.as_table())
            .is_some()
            && !claimed.contains(file)
            && !excluded.contains(file)
        {
            groups.push(WorkspaceGroup {
                root: None,
                members: vec![file.clone()],
            });
        }
    }

    Ok(groups)
}

struct Candidate {
    manifest_file: String,
    package_name: String,
    workspace_root: Option<String>,
}

fn prepare_crates(
    groups: &[WorkspaceGroup],
    manifests: &OrderedMap<String, Manifest>,
    limits: &mut Vec<RustTreeLimit>,
) -> Vec<PreparedCrate> {
    let mut candidates: Vec<Candidate> = Vec::new();
    for group in groups {
        for member_file in &group.members {
            let manifest = manifests.get(member_file).expect("member manifest exists");
            let package_name = manifest
                .doc
                .get("package")
                .and_then(|value| value.as_table())
                .and_then(|table| table.get("name"))
                .and_then(|value| value.as_str());
            match package_name {
                Some(name) => candidates.push(Candidate {
                    manifest_file: member_file.clone(),
                    package_name: name.to_string(),
                    workspace_root: group.root.clone(),
                }),
                None => limits.push(RustTreeLimit {
                    kind: "member-missing".to_string(),
                    file: member_file.clone(),
                    line: None,
                    detail: "member manifest has no [package].name".to_string(),
                }),
            }
        }
    }

    let mut name_counts: FxHashMap<&str, usize> = FxHashMap::default();
    for candidate in &candidates {
        *name_counts
            .entry(candidate.package_name.as_str())
            .or_insert(0) += 1;
    }

    let mut prepared: Vec<PreparedCrate> = Vec::with_capacity(candidates.len());
    for candidate in &candidates {
        let manifest = manifests
            .get(&candidate.manifest_file)
            .expect("candidate manifest exists");
        let directory = dir_of(&candidate.manifest_file).to_string();
        let id = if name_counts[candidate.package_name.as_str()] > 1 {
            format!(
                "{}@{}",
                candidate.package_name,
                if directory.is_empty() {
                    "."
                } else {
                    &directory
                }
            )
        } else {
            candidate.package_name.clone()
        };
        let lib_disabled = matches!(manifest.doc.get("lib"), Some(TomlVal::Bool(false)));
        let lib_path = manifest
            .doc
            .get("lib")
            .and_then(|value| value.as_table())
            .and_then(|table| table.get("path"))
            .and_then(|value| value.as_str());
        let lib_root = if lib_disabled {
            None
        } else if let Some(path) = lib_path {
            Some(posix_join(&directory, path))
        } else {
            Some(posix_join(&directory, "src/lib.rs"))
        };
        let line = manifest.line_of(&["package", "name"]).unwrap_or(1);
        prepared.push(PreparedCrate {
            id,
            package_name: candidate.package_name.clone(),
            manifest: candidate.manifest_file.clone(),
            workspace_manifest: candidate.workspace_root.clone(),
            line,
            external: 0,
            directory,
            lib_root,
            dep_idents: FxHashMap::default(),
        });
    }

    let prepared_by_manifest: FxHashMap<&str, (&Manifest, &str)> = prepared
        .iter()
        .map(|krate| {
            (
                krate.manifest.as_str(),
                (manifests.get(&krate.manifest).unwrap(), krate.id.as_str()),
            )
        })
        .collect();
    for group in groups {
        let root_manifest = group.root.as_ref().and_then(|file| manifests.get(file));
        let group_members: Vec<(&Manifest, &str)> = group
            .members
            .iter()
            .filter_map(|file| prepared_by_manifest.get(file.as_str()).copied())
            .collect();
        limits.extend(lint_limits(root_manifest, &group_members));
    }
    prepared
}

pub(super) fn collect_workspace_rows(
    manifests: &OrderedMap<String, Manifest>,
    limits: &mut Vec<RustTreeLimit>,
) -> Vec<RustTreeWorkspace> {
    let mut workspaces: Vec<RustTreeWorkspace> = Vec::new();
    for manifest in manifests.values() {
        if let Some(workspace) = manifest
            .doc
            .get("workspace")
            .and_then(|value| value.as_table())
        {
            let members = workspace
                .get("members")
                .and_then(|value| value.as_array())
                .map(|array| array.iter().map(|value| value.to_js_string()).collect())
                .unwrap_or_default();
            workspaces.push(RustTreeWorkspace {
                manifest: manifest.file.clone(),
                members,
            });
            for key in ["patch", "replace"] {
                if manifest.doc.contains_key(key) {
                    limits.push(RustTreeLimit {
                        kind: "unsupported-key".to_string(),
                        file: manifest.file.clone(),
                        line: manifest.line_of(&[key]),
                        detail: format!(
                            "[{key}] can redirect dependencies; its effect is not applied"
                        ),
                    });
                }
            }
        }
    }
    workspaces
}
