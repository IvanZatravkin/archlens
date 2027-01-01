use rustc_hash::{FxHashMap, FxHashSet};

use super::super::cargo::{Manifest, TomlVal, posix_join};
use super::workspace::{PreparedCrate, Workspace};
use crate::rust::types::{OrderedMap, RustTreeRoot};
use archlens_types::rust::RustTreeCrate;

pub(super) struct CollectedRoots {
    pub(super) roots: Vec<RustTreeRoot>,
    pub(super) crates: Vec<RustTreeCrate>,
    pub(super) roots_by_manifest: FxHashMap<String, Vec<RustTreeRoot>>,
}

pub(super) fn collect_roots(workspace: &Workspace<'_>) -> CollectedRoots {
    let mut crates: Vec<RustTreeCrate> = Vec::with_capacity(workspace.prepared.len());
    let mut roots: Vec<RustTreeRoot> = Vec::new();
    let mut roots_by_manifest: FxHashMap<String, Vec<RustTreeRoot>> = FxHashMap::default();

    for krate in &workspace.prepared {
        crates.push(RustTreeCrate {
            id: krate.id.clone(),
            name: krate.package_name.clone(),
            manifest: krate.manifest.clone(),
            line: krate.line,
            workspace: krate.workspace_manifest.clone(),
            external: krate.external,
        });
        let Some(manifest) = workspace.manifests.get(&krate.manifest) else {
            continue;
        };
        let Some(package) = manifest
            .doc
            .get("package")
            .and_then(|value| value.as_table())
        else {
            continue;
        };
        let crate_roots = roots_for_crate(
            krate,
            manifest,
            package,
            &workspace.paths,
            &workspace.inventory_set,
        );
        roots_by_manifest.insert(krate.manifest.clone(), crate_roots.clone());
        roots.extend(crate_roots);
    }

    CollectedRoots {
        roots,
        crates,
        roots_by_manifest,
    }
}

fn roots_for_crate(
    krate: &PreparedCrate,
    manifest: &Manifest,
    package: &OrderedMap<String, TomlVal>,
    paths: &[&str],
    inventory_set: &FxHashSet<&str>,
) -> Vec<RustTreeRoot> {
    let dir = &krate.directory;
    let dir_prefix = if dir.is_empty() {
        String::new()
    } else {
        format!("{dir}/")
    };
    let all_rs: Vec<&str> = paths
        .iter()
        .copied()
        .filter(|file| file.ends_with(".rs") && (dir.is_empty() || file.starts_with(&dir_prefix)))
        .collect();
    let mut seen: FxHashSet<String> = FxHashSet::default();
    let mut roots = Vec::new();
    let lib_tbl = manifest.doc.get("lib").and_then(|value| value.as_table());
    let lib_path_str = lib_tbl
        .and_then(|table| table.get("path"))
        .and_then(|value| value.as_str());
    let lib_path = match lib_path_str {
        Some(path) => posix_join(dir, path),
        None => posix_join(dir, "src/lib.rs"),
    };
    let has_lib = !matches!(manifest.doc.get("lib"), Some(TomlVal::Bool(false)))
        && (inventory_set.contains(lib_path.as_str()) || lib_path_str.is_some());
    if has_lib {
        add_root(
            krate,
            &mut seen,
            &mut roots,
            "lib",
            "lib".to_string(),
            lib_path,
            krate.id.clone(),
        );
    }
    collect_declared_bins(
        krate,
        manifest,
        has_lib,
        inventory_set,
        &mut seen,
        &mut roots,
    );
    if package.get("autobins").and_then(|value| value.as_bool()) != Some(false) {
        collect_auto_bins(
            krate,
            &all_rs,
            has_lib,
            inventory_set,
            &mut seen,
            &mut roots,
        );
    }
    collect_other_targets(
        krate,
        manifest,
        package,
        &all_rs,
        inventory_set,
        &mut seen,
        &mut roots,
    );
    roots
}

fn collect_declared_bins(
    krate: &PreparedCrate,
    manifest: &Manifest,
    has_lib: bool,
    inventory_set: &FxHashSet<&str>,
    seen: &mut FxHashSet<String>,
    roots: &mut Vec<RustTreeRoot>,
) {
    let declared_bins: Vec<&OrderedMap<String, TomlVal>> = manifest
        .doc
        .get("bin")
        .and_then(|value| value.as_array())
        .map(|array| array.iter().filter_map(|value| value.as_table()).collect())
        .unwrap_or_default();
    for entry in &declared_bins {
        let name = entry
            .get("name")
            .and_then(|value| value.as_str())
            .unwrap_or(&krate.package_name)
            .to_string();
        let file = if let Some(path) = entry.get("path").and_then(|value| value.as_str()) {
            posix_join(&krate.directory, path)
        } else if name == krate.package_name
            && inventory_set.contains(posix_join(&krate.directory, "src/main.rs").as_str())
        {
            posix_join(&krate.directory, "src/main.rs")
        } else if inventory_set
            .contains(posix_join(&krate.directory, &format!("src/bin/{name}.rs")).as_str())
        {
            posix_join(&krate.directory, &format!("src/bin/{name}.rs"))
        } else {
            posix_join(&krate.directory, &format!("src/bin/{name}/main.rs"))
        };
        let id = if !has_lib
            && declared_bins.len() == 1
            && file == posix_join(&krate.directory, "src/main.rs")
        {
            krate.id.clone()
        } else {
            format!("{}/bin:{name}", krate.id)
        };
        add_root(krate, seen, roots, "bin", name, file, id);
    }
}

fn collect_auto_bins(
    krate: &PreparedCrate,
    all_rs: &[&str],
    has_lib: bool,
    inventory_set: &FxHashSet<&str>,
    seen: &mut FxHashSet<String>,
    roots: &mut Vec<RustTreeRoot>,
) {
    let main = posix_join(&krate.directory, "src/main.rs");
    if inventory_set.contains(main.as_str()) {
        let id = if has_lib {
            format!("{}/bin:main", krate.id)
        } else {
            krate.id.clone()
        };
        add_root(krate, seen, roots, "bin", "main".to_string(), main, id);
    }
    for &file in all_rs {
        let rel = if krate.directory.is_empty() {
            file
        } else {
            &file[krate.directory.len() + 1..]
        };
        if let Some(name) = match_auto_target(rel, "src/bin") {
            add_root(
                krate,
                seen,
                roots,
                "bin",
                name.to_string(),
                file.to_string(),
                format!("{}/bin:{name}", krate.id),
            );
        }
    }
}

fn collect_other_targets(
    krate: &PreparedCrate,
    manifest: &Manifest,
    package: &OrderedMap<String, TomlVal>,
    all_rs: &[&str],
    inventory_set: &FxHashSet<&str>,
    seen: &mut FxHashSet<String>,
    roots: &mut Vec<RustTreeRoot>,
) {
    for (kind, folder, auto_key) in [
        ("test", "tests", "autotests"),
        ("example", "examples", "autoexamples"),
        ("bench", "benches", "autobenches"),
    ] {
        if let Some(entries) = manifest.doc.get(kind).and_then(|value| value.as_array()) {
            for entry in entries.iter().filter_map(|value| value.as_table()) {
                let name = entry
                    .get("name")
                    .and_then(|value| value.as_str())
                    .unwrap_or("target")
                    .to_string();
                let direct = posix_join(&krate.directory, &format!("{folder}/{name}.rs"));
                let file = if let Some(path) = entry.get("path").and_then(|value| value.as_str()) {
                    posix_join(&krate.directory, path)
                } else if inventory_set.contains(direct.as_str()) {
                    direct
                } else {
                    posix_join(&krate.directory, &format!("{folder}/{name}/main.rs"))
                };
                add_root(
                    krate,
                    seen,
                    roots,
                    kind,
                    name.clone(),
                    file,
                    format!("{}/{kind}:{name}", krate.id),
                );
            }
        }
        if package.get(auto_key).and_then(|value| value.as_bool()) == Some(false) {
            continue;
        }
        for &file in all_rs {
            let rel = if krate.directory.is_empty() {
                file
            } else {
                &file[krate.directory.len() + 1..]
            };
            if let Some(name) = match_auto_target(rel, folder) {
                add_root(
                    krate,
                    seen,
                    roots,
                    kind,
                    name.to_string(),
                    file.to_string(),
                    format!("{}/{kind}:{name}", krate.id),
                );
            }
        }
    }
}

fn add_root(
    krate: &PreparedCrate,
    seen: &mut FxHashSet<String>,
    roots: &mut Vec<RustTreeRoot>,
    kind: &'static str,
    name: String,
    file: String,
    id: String,
) {
    if seen.insert(file.clone()) {
        let target = if kind == "lib" {
            "lib".to_string()
        } else {
            format!("{kind}:{name}")
        };
        roots.push(RustTreeRoot {
            crate_id: krate.id.clone(),
            manifest: krate.manifest.clone(),
            target,
            file,
            id,
        });
    }
}

fn match_auto_target<'a>(rel: &'a str, folder: &str) -> Option<&'a str> {
    let rest = rel.strip_prefix(folder)?.strip_prefix('/')?;
    if let Some(name) = rest.strip_suffix("/main.rs") {
        if !name.is_empty() && !name.contains('/') {
            return Some(name);
        }
        return None;
    }
    if let Some(name) = rest.strip_suffix(".rs")
        && !name.is_empty()
        && !name.contains('/')
    {
        return Some(name);
    }
    None
}
