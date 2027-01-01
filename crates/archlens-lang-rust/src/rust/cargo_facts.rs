//! arch-engine `rust/{cargo,cargo-manifest,cargo-workspaces,cargo-lints}`: workspace, dependency
//! and lint facts, read with the manifest reader the crate tree already uses.

mod dependencies;
mod inheritance;
mod targets;

use std::collections::{HashMap, HashSet};

use indexmap::{IndexMap, IndexSet};

use crate::rust::cargo::{
    Manifest, TomlVal, dir_of, is_manifest, member_glob, parse_manifest, posix_join,
};
use crate::rust::types::OrderedMap;
use archlens_engine::snapshot::js_locale_cmp;
use archlens_types::EngineSnapshot;

pub(crate) struct Crate {
    pub id: String,
    pub package_name: String,
    pub directory: String,
    pub manifest: String,
    pub line: u32,
    pub lib_root: Option<String>,
    pub target_roots: Vec<String>,
    /// `(kind, path)`.
    pub targets: Vec<(&'static str, String)>,
    pub external: u32,
    pub has_lints: bool,
    pub lints_inherited: bool,
    /// `None` marks a dependency outside the workspace.
    pub dep_idents: HashMap<String, Option<String>>,
}

pub(crate) struct Dependency {
    pub from_manifest: String,
    /// The path dependency's manifest; empty for an external package.
    pub to_manifest: String,
    pub alias: String,
    pub kind: &'static str,
    pub platform: Option<String>,
    /// The features enabling an optional dependency.
    pub optional: Option<Vec<String>>,
    pub line: u32,
}

pub(crate) struct External {
    pub dependency: Dependency,
    pub package_name: String,
}

#[derive(Clone)]
pub(crate) struct Lint {
    pub workspace: bool,
    pub crate_id: Option<String>,
    pub manifest: String,
    pub line: u32,
    pub tool: String,
    pub lint: String,
    pub level: String,
    pub inherited: bool,
    pub priority: Option<f64>,
}

pub(crate) struct CargoLimit {
    pub file: String,
    pub line: Option<u32>,
    pub kind: String,
    pub detail: String,
}

#[derive(Default)]
pub(crate) struct Cargo {
    pub crates: Vec<Crate>,
    pub dependencies: Vec<Dependency>,
    pub externals: Vec<External>,
    pub lints: Vec<Lint>,
    pub limits: Vec<CargoLimit>,
}

impl Cargo {
    fn limit(&mut self, file: &str, line: Option<u32>, kind: &str, detail: String) {
        self.limits.push(CargoLimit {
            file: file.to_string(),
            line,
            kind: kind.to_string(),
            detail,
        });
    }
}

fn table<'a>(
    map: &'a OrderedMap<String, TomlVal>,
    key: &str,
) -> Option<&'a OrderedMap<String, TomlVal>> {
    map.get(key).and_then(TomlVal::as_table)
}

fn string<'a>(map: Option<&'a OrderedMap<String, TomlVal>>, key: &str) -> Option<&'a str> {
    map?.get(key).and_then(TomlVal::as_str)
}

fn strings(value: Option<&TomlVal>) -> Vec<String> {
    value
        .and_then(TomlVal::as_array)
        .unwrap_or_default()
        .iter()
        .map(TomlVal::to_js_string)
        .collect()
}

struct Group<'a> {
    root: Option<&'a Manifest>,
    members: Vec<&'a Manifest>,
}

/// Membership is local to each workspace root; unclaimed packages stand alone.
fn crate_groups<'a>(
    manifests: &'a IndexMap<String, Manifest>,
    paths: &IndexSet<String>,
    cargo: &mut Cargo,
) -> Result<Vec<Group<'a>>, String> {
    let has_package = |manifest: &Manifest| table(&manifest.doc, "package").is_some();
    let mut roots: Vec<&Manifest> = manifests
        .values()
        .filter(|manifest| table(&manifest.doc, "workspace").is_some())
        .collect();
    roots.sort_by(|a, b| js_locale_cmp(&a.file, &b.file));
    let workspace_directories: HashSet<&str> =
        roots.iter().map(|root| dir_of(&root.file)).collect();
    let mut claimed: HashSet<&str> = HashSet::new();
    let mut excluded: HashSet<&str> = HashSet::new();
    let mut groups = Vec::new();
    for &root in &roots {
        let workspace = table(&root.doc, "workspace");
        let member_patterns = strings(workspace.and_then(|w| w.get("members")));
        let excludes: Vec<_> = strings(workspace.and_then(|w| w.get("exclude")))
            .iter()
            .map(|entry| member_glob(&posix_join(dir_of(&root.file), entry)))
            .collect::<Result<_, _>>()?;
        let excluded_here: HashSet<&str> = paths
            .iter()
            .filter(|file| {
                let directory = dir_of(file);
                excludes.iter().any(|exclude| {
                    exclude.is_match(directory) || exclude.is_match(&format!("{directory}/entry"))
                })
            })
            .map(String::as_str)
            .collect();
        for file in &excluded_here {
            if let Some((file, _)) = manifests.get_key_value(*file) {
                excluded.insert(file);
            }
        }
        let mut members: IndexSet<&str> = IndexSet::new();
        if has_package(root) {
            members.insert(&root.file);
            claimed.insert(&root.file);
        }
        for pattern in member_patterns {
            let directory = posix_join(dir_of(&root.file), &pattern);
            let matcher = member_glob(&if directory.is_empty() {
                "Cargo.toml".to_string()
            } else {
                format!("{directory}/Cargo.toml")
            })?;
            let hits: Vec<&String> = paths
                .iter()
                .filter(|file| {
                    (**file == root.file || !workspace_directories.contains(dir_of(file)))
                        && matcher.is_match(file)
                        && !excluded_here.contains(file.as_str())
                })
                .collect();
            if hits.is_empty() {
                cargo.limit(
                    &root.file,
                    root.line_of(&["workspace", "members"]),
                    "not-collected",
                    format!("member \"{pattern}\" matches no captured Cargo.toml"),
                );
            }
            for file in hits {
                // An uncaptured manifest is claimed too; it has nothing to add.
                if let Some((file, _)) = manifests.get_key_value(file)
                    && claimed.insert(file)
                {
                    members.insert(file);
                }
            }
        }
        groups.push(Group {
            root: Some(root),
            members: members
                .iter()
                .filter_map(|file| manifests.get(*file))
                .collect(),
        });
    }
    for manifest in manifests.values() {
        if has_package(manifest)
            && !claimed.contains(manifest.file.as_str())
            && !excluded.contains(manifest.file.as_str())
        {
            groups.push(Group {
                root: None,
                members: vec![manifest],
            });
        }
    }
    Ok(groups)
}

struct Prepared<'a> {
    manifest: &'a Manifest,
    root: Option<&'a Manifest>,
}

fn prepare<'a>(
    groups: Vec<Group<'a>>,
    snapshot: &EngineSnapshot,
    cargo: &mut Cargo,
) -> Vec<Prepared<'a>> {
    let mut candidates = Vec::new();
    for group in groups {
        let workspace = std::rc::Rc::new(inheritance::workspace_lints(group.root, cargo));
        cargo.lints.extend(workspace.lints.iter().cloned());
        for manifest in group.members {
            match string(table(&manifest.doc, "package"), "name") {
                Some(name) => {
                    candidates.push((manifest, name.to_string(), group.root, workspace.clone()));
                }
                None => cargo.limit(
                    &manifest.file,
                    None,
                    "not-collected",
                    "member manifest has no [package].name".to_string(),
                ),
            }
        }
    }
    let mut names: HashMap<String, usize> = HashMap::new();
    for (_, name, ..) in &candidates {
        *names.entry(name.clone()).or_default() += 1;
    }
    let mut prepared = Vec::new();
    for (manifest, package, root, workspace) in candidates {
        let directory = dir_of(&manifest.file).to_string();
        let id = if names[&package] > 1 {
            let at = if directory.is_empty() {
                "."
            } else {
                &directory
            };
            format!("{package}@{at}")
        } else {
            package.clone()
        };
        let lib_root = if manifest.doc.get("lib").and_then(TomlVal::as_bool) == Some(false) {
            None
        } else {
            let path = string(table(&manifest.doc, "lib"), "path").unwrap_or("src/lib.rs");
            Some(posix_join(&directory, path))
        };
        let (target_roots, targets) = targets::crate_targets(
            manifest,
            &directory,
            &package,
            lib_root.as_deref(),
            snapshot,
        );
        let (has_lints, lints_inherited) =
            inheritance::crate_lints(manifest, &id, &workspace, cargo);
        cargo.crates.push(Crate {
            id,
            package_name: package,
            directory,
            manifest: manifest.file.clone(),
            line: manifest.line_of(&["package", "name"]).unwrap_or(1),
            lib_root,
            target_roots,
            targets,
            external: 0,
            has_lints,
            lints_inherited,
            dep_idents: HashMap::new(),
        });
        prepared.push(Prepared { manifest, root });
    }
    prepared
}

/// Collects lint validation limits for one workspace group using the crate graph's limit kinds.
pub(super) fn lint_limits(
    root: Option<&Manifest>,
    members: &[(&Manifest, &str)],
) -> Vec<archlens_types::rust::RustTreeLimit> {
    let mut cargo = Cargo::default();
    let workspace = inheritance::workspace_lints(root, &mut cargo);
    for (manifest, crate_id) in members {
        inheritance::crate_lints(manifest, crate_id, &workspace, &mut cargo);
    }
    cargo
        .limits
        .into_iter()
        .map(|limit| archlens_types::rust::RustTreeLimit {
            kind: if limit.kind == "parse-error" {
                "manifest-unparsed"
            } else {
                "unsupported-key"
            }
            .to_string(),
            file: limit.file,
            line: limit.line,
            detail: limit.detail,
        })
        .collect()
}

/// `buildRustCargoFacts`.
pub(crate) fn cargo_facts(snapshot: &EngineSnapshot) -> Result<Cargo, String> {
    let mut cargo = Cargo::default();
    let files = snapshot.files.keys().filter(|file| is_manifest(file));
    let mut paths: IndexSet<String> = files.cloned().collect();
    let mut manifests = IndexMap::new();
    for file in &paths {
        let mut broken = Vec::new();
        match parse_manifest(file, &snapshot.files[file], &mut broken) {
            Some(manifest) => {
                manifests.insert(file.clone(), manifest);
            }
            None => {
                for limit in broken {
                    cargo.limit(file, limit.line, "parse-error", limit.detail);
                }
            }
        }
    }
    for entry in &snapshot.uncaptured {
        if entry.kind != "directory"
            && is_manifest(&entry.path)
            && !snapshot.files.contains_key(&entry.path)
        {
            paths.insert(entry.path.clone());
            cargo.limit(
                &entry.path,
                None,
                "not-collected",
                format!("Cargo manifest was not captured ({})", entry.reason),
            );
        }
    }
    let groups = crate_groups(&manifests, &paths, &mut cargo)?;
    let prepared = prepare(groups, snapshot, &mut cargo);
    dependencies::resolve_dependencies(&prepared, &manifests, &paths, &mut cargo);
    Ok(cargo)
}
