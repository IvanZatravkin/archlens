use std::collections::BTreeMap;

use indexmap::{IndexMap, IndexSet};

use crate::rust::cargo::{Manifest, dir_of, posix_join};
use crate::rust::types::OrderedMap;

use super::{Cargo, Dependency, External, Prepared, TomlVal, string, table};

const DEPENDENCY_KINDS: [(&str, &str); 5] = [
    ("dependencies", "normal"),
    ("dev-dependencies", "dev"),
    ("dev_dependencies", "dev"),
    ("build-dependencies", "build"),
    ("build_dependencies", "build"),
];

struct DependencyTable<'a> {
    prefix: Vec<&'a str>,
    key: &'static str,
    kind: &'static str,
    platform: Option<&'a String>,
    entries: &'a OrderedMap<String, TomlVal>,
}

fn dependency_tables(manifest: &Manifest) -> Vec<DependencyTable<'_>> {
    let mut tables = Vec::new();
    for (key, kind) in DEPENDENCY_KINDS {
        if let Some(entries) = table(&manifest.doc, key) {
            tables.push(DependencyTable {
                prefix: Vec::new(),
                key,
                kind,
                platform: None,
                entries,
            });
        }
    }
    for (platform, target) in table(&manifest.doc, "target").iter().flat_map(|t| t.iter()) {
        let Some(target) = target.as_table() else {
            continue;
        };
        for (key, kind) in DEPENDENCY_KINDS {
            if let Some(entries) = table(target, key) {
                tables.push(DependencyTable {
                    prefix: vec!["target", platform.as_str()],
                    key,
                    kind,
                    platform: Some(platform),
                    entries,
                });
            }
        }
    }
    tables
}

struct DependencyResolution<'a> {
    index: usize,
    manifest: &'a Manifest,
    root: Option<&'a Manifest>,
    inherited: Option<&'a OrderedMap<String, TomlVal>>,
    features: Option<&'a OrderedMap<String, TomlVal>>,
    by_directory: &'a BTreeMap<String, (String, String, String)>,
    manifests: &'a IndexMap<String, Manifest>,
    paths: &'a IndexSet<String>,
}

impl DependencyResolution<'_> {
    fn resolve_table(&self, mut table: DependencyTable<'_>, cargo: &mut Cargo) {
        table.prefix.push(table.key);
        for (alias, raw) in table.entries.iter() {
            let mut prefix = table.prefix.clone();
            prefix.push(alias);
            self.resolve_entry(&table, &prefix, alias, raw, cargo);
        }
    }

    fn resolve_entry(
        &self,
        table: &DependencyTable<'_>,
        prefix: &[&str],
        alias: &String,
        raw: &TomlVal,
        cargo: &mut Cargo,
    ) {
        let spec = raw.as_table();
        let flag = |key| {
            spec.and_then(|spec| spec.get(key))
                .and_then(TomlVal::as_bool)
        };
        let from_workspace = flag("workspace") == Some(true);
        let source = self
            .inherited
            .and_then(|inherited| super::table(inherited, alias))
            .filter(|_| from_workspace)
            .or(spec);
        let line = self.manifest.line_of(prefix).unwrap_or(1);
        let ident = alias.replace('-', "_");
        if from_workspace && self.inherited.and_then(|i| i.get(alias)).is_none() {
            cargo.limit(
                &self.manifest.file,
                Some(line),
                "not-collected",
                format!("{alias} inherits from [workspace.dependencies], which has no such entry"),
            );
            return;
        }
        let package = |map: Option<&OrderedMap<String, TomlVal>>| {
            map.and_then(|map| map.get("package"))
                .map(TomlVal::to_js_string)
        };
        let name = package(spec)
            .or_else(|| package(source))
            .unwrap_or_else(|| alias.clone());
        let enabled_by: Vec<String> = self
            .features
            .iter()
            .flat_map(|features| features.iter())
            .filter(|(_, values)| {
                values.as_array().unwrap_or_default().iter().any(|value| {
                    value.as_str() == Some(alias.as_str())
                        || value.as_str() == Some(format!("dep:{alias}").as_str())
                        || value.to_js_string().starts_with(&format!("{alias}/"))
                })
            })
            .map(|(feature, _)| feature.clone())
            .collect();
        let own_path = string(spec, "path");
        let path_value = own_path.or_else(|| string(source, "path").filter(|_| from_workspace));
        let base = match self.root {
            Some(root) if own_path != path_value => dir_of(&root.file),
            _ => dir_of(&self.manifest.file),
        };
        let directory = path_value.map(|path| posix_join(base, path));
        let target = directory
            .as_ref()
            .and_then(|dir| self.by_directory.get(dir));
        let mut dependency = Dependency {
            from_manifest: self.manifest.file.clone(),
            to_manifest: String::new(),
            alias: ident.clone(),
            kind: table.kind,
            platform: table.platform.cloned(),
            optional: (flag("optional") == Some(true)).then_some(enabled_by),
            line,
        };
        let Some((id, package_name, to_manifest)) = target else {
            let target_manifest = directory.map(|dir| posix_join(&dir, "Cargo.toml"));
            match target_manifest.filter(|target| {
                self.paths.contains(target) && !self.manifests.contains_key(target)
            }) {
                Some(target) => cargo.limit(
                    &self.manifest.file,
                    Some(line),
                    "not-collected",
                    format!(
                        "{alias} path dependency manifest {target} is present but was not collected"
                    ),
                ),
                None => {
                    let krate = &mut cargo.crates[self.index];
                    krate.dep_idents.insert(ident, None);
                    krate.external += 1;
                    cargo.externals.push(External {
                        dependency,
                        package_name: name,
                    });
                }
            }
            return;
        };
        if name != *package_name {
            cargo.limit(
                &self.manifest.file,
                Some(line),
                "not-collected",
                format!("{alias} path dependency names {name}, but resolves to {id}"),
            );
            return;
        }
        cargo.crates[self.index]
            .dep_idents
            .insert(ident, Some(id.clone()));
        dependency.to_manifest = to_manifest.clone();
        cargo.dependencies.push(dependency);
    }
}

pub(super) fn resolve_dependencies(
    prepared: &[Prepared<'_>],
    manifests: &IndexMap<String, Manifest>,
    paths: &IndexSet<String>,
    cargo: &mut Cargo,
) {
    let by_directory: BTreeMap<String, (String, String, String)> = cargo
        .crates
        .iter()
        .map(|krate| {
            let found = (
                krate.id.clone(),
                krate.package_name.clone(),
                krate.manifest.clone(),
            );
            (krate.directory.clone(), found)
        })
        .collect();
    for (index, prepared) in prepared.iter().enumerate() {
        let manifest = prepared.manifest;
        let root = prepared.root;
        let inherited = root
            .and_then(|root| table(&root.doc, "workspace"))
            .and_then(|workspace| table(workspace, "dependencies"));
        let resolution = DependencyResolution {
            index,
            manifest,
            root,
            inherited,
            features: table(&manifest.doc, "features"),
            by_directory: &by_directory,
            manifests,
            paths,
        };
        for table in dependency_tables(manifest) {
            resolution.resolve_table(table, cargo);
        }
    }
}
