use rustc_hash::{FxHashMap, FxHashSet};

use super::super::cargo::{Manifest, TomlVal, dir_of, posix_join};
use super::workspace::{PreparedCrate, Workspace};
use crate::rust::types::{OrderedMap, RustCrateUseDependency};
use archlens_types::rust::{RustTreeAnchor, RustTreeDependency, RustTreeLimit, RustTreeOptional};

const DEP_KINDS: &[(&str, &str)] = &[
    ("dependencies", "normal"),
    ("dev-dependencies", "dev"),
    ("dev_dependencies", "dev"),
    ("build-dependencies", "build"),
    ("build_dependencies", "build"),
];

type DepTable<'a> = (
    Vec<String>,
    &'static str,
    Option<String>,
    &'a OrderedMap<String, TomlVal>,
);

pub(super) struct CollectedDependencies {
    pub(super) dependencies: Vec<RustTreeDependency>,
    pub(super) use_dependencies: Vec<RustCrateUseDependency>,
}

struct Resolver<'a> {
    dir_to_idx: FxHashMap<String, usize>,
    manifest_path_set: &'a FxHashSet<String>,
    manifests: &'a OrderedMap<String, Manifest>,
}

struct CrateSource<'a> {
    index: usize,
    manifest_file: String,
    workspace_file: Option<String>,
    crate_dir: String,
    crate_id: String,
    manifest: &'a Manifest,
    workspace_dependencies: Option<&'a OrderedMap<String, TomlVal>>,
    features: Option<&'a OrderedMap<String, TomlVal>>,
}

struct DependencyEntry<'a> {
    table_path: Vec<String>,
    kind: &'static str,
    platform: Option<String>,
    alias: &'a String,
    raw: &'a TomlVal,
}

struct Resolution<'a> {
    prepared: &'a mut [PreparedCrate],
    limits: &'a mut Vec<RustTreeLimit>,
    dependencies: Vec<RustTreeDependency>,
    use_dependencies: Vec<RustCrateUseDependency>,
}

pub(super) fn collect_dependencies(workspace: &mut Workspace<'_>) -> CollectedDependencies {
    let dir_to_idx: FxHashMap<String, usize> = workspace
        .prepared
        .iter()
        .enumerate()
        .map(|(index, krate)| (krate.directory.clone(), index))
        .collect();
    let resolver = Resolver {
        dir_to_idx,
        manifest_path_set: &workspace.manifest_path_set,
        manifests: &workspace.manifests,
    };
    let mut resolution = Resolution {
        prepared: &mut workspace.prepared,
        limits: &mut workspace.limits,
        dependencies: Vec::new(),
        use_dependencies: Vec::new(),
    };

    for index in 0..resolution.prepared.len() {
        let source = crate_source(index, resolution.prepared, resolver.manifests);
        for (table_path, kind, platform, dependencies) in dependency_tables(source.manifest) {
            for (alias, raw) in dependencies.iter() {
                resolve_entry(
                    &mut resolution,
                    &resolver,
                    &source,
                    DependencyEntry {
                        table_path: table_path.clone(),
                        kind,
                        platform: platform.clone(),
                        alias,
                        raw,
                    },
                );
            }
        }
    }

    CollectedDependencies {
        dependencies: resolution.dependencies,
        use_dependencies: resolution.use_dependencies,
    }
}

fn crate_source<'a>(
    index: usize,
    prepared: &[PreparedCrate],
    manifests: &'a OrderedMap<String, Manifest>,
) -> CrateSource<'a> {
    let krate = &prepared[index];
    let manifest_file = krate.manifest.clone();
    let workspace_file = krate.workspace_manifest.clone();
    let manifest = manifests
        .get(&manifest_file)
        .expect("crate manifest exists");
    let workspace_dependencies = workspace_file
        .as_ref()
        .and_then(|file| manifests.get(file))
        .and_then(|manifest| manifest.doc.get("workspace"))
        .and_then(|value| value.as_table())
        .and_then(|table| table.get("dependencies"))
        .and_then(|value| value.as_table());

    CrateSource {
        index,
        manifest_file,
        workspace_file,
        crate_dir: krate.directory.clone(),
        crate_id: krate.id.clone(),
        manifest,
        workspace_dependencies,
        features: manifest
            .doc
            .get("features")
            .and_then(|value| value.as_table()),
    }
}

fn dependency_tables(manifest: &Manifest) -> Vec<DepTable<'_>> {
    let mut tables: Vec<DepTable<'_>> = Vec::new();
    for &(key, kind) in DEP_KINDS {
        if let Some(table) = manifest.doc.get(key).and_then(|value| value.as_table()) {
            tables.push((vec![key.to_string()], kind, None, table));
        }
    }
    if let Some(targets) = manifest
        .doc
        .get("target")
        .and_then(|value| value.as_table())
    {
        for (platform, target) in targets.iter() {
            if let Some(target) = target.as_table() {
                for &(key, kind) in DEP_KINDS {
                    if let Some(table) = target.get(key).and_then(|value| value.as_table()) {
                        tables.push((
                            vec!["target".to_string(), platform.clone(), key.to_string()],
                            kind,
                            Some(platform.clone()),
                            table,
                        ));
                    }
                }
            }
        }
    }
    tables
}

fn resolve_entry(
    resolution: &mut Resolution<'_>,
    resolver: &Resolver<'_>,
    source: &CrateSource<'_>,
    entry: DependencyEntry<'_>,
) {
    let spec = entry.raw.as_table();
    let is_workspace = spec
        .and_then(|table| table.get("workspace"))
        .and_then(|value| value.as_bool())
        == Some(true);
    let inherited = source
        .workspace_dependencies
        .and_then(|dependencies| dependencies.get(entry.alias));
    let mut key_path = entry.table_path;
    key_path.push(entry.alias.clone());
    let line = source.manifest.line_of_owned(&key_path).unwrap_or(1);
    let ident = entry.alias.replace('-', "_");
    if is_workspace && inherited.is_none() {
        resolution.limits.push(RustTreeLimit {
            kind: "unsupported-key".to_string(),
            file: source.manifest_file.clone(),
            line: Some(line),
            detail: format!(
                "{} inherits from [workspace.dependencies], which has no such entry",
                entry.alias
            ),
        });
        return;
    }
    let inherited_source = if is_workspace {
        inherited.and_then(|value| value.as_table())
    } else {
        spec
    };
    let dependency_name = spec
        .and_then(|table| table.get("package"))
        .or_else(|| inherited_source.and_then(|table| table.get("package")))
        .map(|value| value.to_js_string())
        .unwrap_or_else(|| entry.alias.clone());
    let optional = spec
        .and_then(|table| table.get("optional"))
        .and_then(|value| value.as_bool())
        == Some(true);
    let enabled_by = enabled_features(source.features, entry.alias, optional);
    let spec_path = spec
        .and_then(|table| table.get("path"))
        .and_then(|value| value.as_str());
    let path_value = spec_path.or_else(|| {
        if is_workspace {
            inherited_source
                .and_then(|table| table.get("path"))
                .and_then(|value| value.as_str())
        } else {
            None
        }
    });
    let base = if spec_path == path_value {
        source.crate_dir.as_str()
    } else if let Some(ref workspace_file) = source.workspace_file {
        dir_of(workspace_file)
    } else {
        source.crate_dir.as_str()
    };
    let target_idx = match dependency_target(path_value, base, entry.alias, resolver) {
        Ok(target) => target,
        Err(detail) => {
            resolution.limits.push(RustTreeLimit {
                kind: "unsupported-key".to_string(),
                file: source.manifest_file.clone(),
                line: Some(line),
                detail,
            });
            return;
        }
    };
    let Some(target_idx) = target_idx else {
        resolution.prepared[source.index]
            .dep_idents
            .insert(ident, None);
        resolution.prepared[source.index].external += 1;
        return;
    };
    if dependency_name != resolution.prepared[target_idx].package_name {
        resolution.limits.push(RustTreeLimit {
            kind: "unsupported-key".to_string(),
            file: source.manifest_file.clone(),
            line: Some(line),
            detail: format!(
                "{} path dependency names {dependency_name}, but resolves to {}",
                entry.alias, resolution.prepared[target_idx].id
            ),
        });
        return;
    }

    let to_id = resolution.prepared[target_idx].id.clone();
    let to_manifest = resolution.prepared[target_idx].manifest.clone();
    resolution.prepared[source.index]
        .dep_idents
        .insert(ident.clone(), Some(to_id.clone()));
    resolution.dependencies.push(RustTreeDependency {
        from: source.crate_id.clone(),
        to: to_id,
        dependency_kind: entry.kind.to_string(),
        platform: entry.platform,
        optional: optional.then_some(RustTreeOptional {
            features: enabled_by,
        }),
        anchor: RustTreeAnchor {
            file: source.manifest_file.clone(),
            line,
        },
    });
    resolution.use_dependencies.push(RustCrateUseDependency {
        from_manifest: source.manifest_file.clone(),
        to_manifest,
        alias: ident,
    });
}

fn enabled_features(
    features: Option<&OrderedMap<String, TomlVal>>,
    alias: &str,
    optional: bool,
) -> Vec<String> {
    if optional {
        features
            .map(|features| {
                features
                    .iter()
                    .filter(|(_, values)| {
                        values.as_array().is_some_and(|array| {
                            array.iter().any(|value| {
                                let value = value.to_js_string();
                                value == alias
                                    || value == format!("dep:{alias}")
                                    || value.starts_with(&format!("{alias}/"))
                            })
                        })
                    })
                    .map(|(feature, _)| feature.clone())
                    .collect()
            })
            .unwrap_or_default()
    } else {
        Vec::new()
    }
}

fn dependency_target(
    path: Option<&str>,
    base: &str,
    alias: &str,
    resolver: &Resolver<'_>,
) -> Result<Option<usize>, String> {
    let target_idx =
        path.and_then(|path| resolver.dir_to_idx.get(&posix_join(base, path)).copied());
    let Some(target_idx) = target_idx else {
        let target_manifest = path.map(|path| posix_join(&posix_join(base, path), "Cargo.toml"));
        if let Some(ref target) = target_manifest
            && resolver.manifest_path_set.contains(target)
            && !resolver.manifests.contains_key(target)
        {
            return Err(format!(
                "{alias} path dependency manifest {target} is present but was not collected"
            ));
        }
        return Ok(None);
    };
    Ok(Some(target_idx))
}
