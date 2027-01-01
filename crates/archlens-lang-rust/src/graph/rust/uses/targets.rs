use std::collections::{HashMap, HashSet};

use crate::rust::cargo_facts::{Cargo, Crate};

use super::sites::{ModNode, Target};

pub(super) enum Prefix<'a> {
    Outcome(Target),
    Imported {
        name: String,
        remaining: &'a [String],
        target: usize,
        unverified: bool,
    },
    Module {
        current: usize,
        remaining: &'a [String],
    },
}

/// An imported name followed to the module that declares it.
pub(super) struct Origin {
    pub(super) item: String,
    pub(super) origin: usize,
    pub(super) unverified: bool,
}

pub(super) struct Context<'a> {
    crates: HashMap<&'a str, &'a Crate>,
    cargo: &'a Cargo,
    lib_roots: HashMap<String, usize>,
    root_macros: HashMap<usize, HashSet<String>>,
}

fn parent_scope(scope: &str) -> Option<&str> {
    let number = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    let (rest, column) = scope.rsplit_once(':')?;
    let (rest, row) = rest.rsplit_once(':')?;
    (number(column) && number(row)).then_some(rest)
}

pub(super) fn scope_chain(scope: &str) -> impl Iterator<Item = &str> {
    std::iter::successors(Some(scope), |scope| parent_scope(scope))
}

fn crate_ident(name: &str) -> String {
    name.replace('-', "_")
}

pub(super) fn imported_origin(nodes: &[&ModNode], start: usize, name: &str) -> Option<Origin> {
    let (mut current, mut name) = (start, name.to_string());
    let mut seen = HashSet::new();
    loop {
        if !seen.insert((current, name.clone())) {
            return None;
        }
        let node = nodes[current];
        if node.has_local_decl(&name) {
            return Some(Origin {
                item: name,
                origin: current,
                unverified: false,
            });
        }
        let imported = node.imported(&name).filter(|imp| !imp.is_module)?;
        if imported.unverified {
            return Some(Origin {
                item: imported.item_name.clone(),
                origin: imported.target,
                unverified: true,
            });
        }
        current = imported.target;
        name = imported.item_name.clone();
    }
}

impl<'a> Context<'a> {
    pub(super) fn new(nodes: &[&ModNode], cargo: &'a Cargo) -> Self {
        let crates: HashMap<&str, &Crate> = cargo
            .crates
            .iter()
            .map(|krate| (krate.manifest.as_str(), krate))
            .collect();
        let mut lib_roots = HashMap::new();
        let mut root_macros: HashMap<usize, HashSet<String>> = HashMap::new();
        for krate in &cargo.crates {
            let found = nodes.iter().position(|node| {
                let file = node.file();
                node.crate_manifest() == Some(&krate.manifest)
                    && node.parent().is_none()
                    && (krate.lib_root.as_deref() == Some(file)
                        || file == "src/lib.rs"
                        || file.ends_with("/src/lib.rs")
                        || (krate.lib_root.is_none()
                            && krate.target_roots.first().is_some_and(|root| root == file)))
            });
            if let Some(found) = found {
                lib_roots.insert(krate.manifest.clone(), found);
            }
        }
        for node in nodes {
            if !node.exported_macros().is_empty() {
                root_macros
                    .entry(node.root())
                    .or_default()
                    .extend(node.exported_macros().iter().cloned());
            }
        }
        Self {
            crates,
            cargo,
            lib_roots,
            root_macros,
        }
    }

    pub(super) fn crate_id(&self, manifest: &str) -> Option<&str> {
        self.crates.get(manifest).map(|krate| krate.id.as_str())
    }

    pub(super) fn prefix<'segments>(
        &self,
        nodes: &[&ModNode],
        at: usize,
        segments: &'segments [String],
        scope: &str,
    ) -> Prefix<'segments> {
        let unresolved = |reason| Prefix::Outcome(Target::Unresolved(reason));
        let rooted = segments.first().is_some_and(|first| first == "::");
        let clean = &segments[usize::from(rooted)..];
        let Some(first) = clean.first().map(String::as_str) else {
            return unresolved(None);
        };
        let node = nodes[at];
        let manifest = node.crate_manifest();
        let krate = manifest.and_then(|manifest| self.crates.get(manifest).copied());
        let plain = !rooted;
        let scoped = || {
            scope_chain(scope)
                .find_map(|scope| node.scoped_imported(scope, first))
                .or_else(|| node.imported(first))
        };
        let dependency = || {
            self.cargo.dependencies.iter().find(|dependency| {
                manifest == Some(dependency.from_manifest.as_str()) && dependency.alias == first
            })
        };
        let mut index = 1;
        let start = if plain && first == "crate" {
            Some(node.root())
        } else if plain && first == "self" {
            Some(at)
        } else if plain && first == "super" {
            let mut current = node.parent();
            while clean.get(index).is_some_and(|segment| segment == "super") {
                current = current.and_then(|current| nodes[current].parent());
                index += 1;
            }
            current
        } else if let Some(child) = node.child(first).filter(|_| plain) {
            Some(child)
        } else if let Some(reason) = node.unmodelled_child(first).filter(|_| plain) {
            return unresolved(Some(reason.to_string()));
        } else if let Some(&lib) = krate
            .filter(|krate| first == crate_ident(&krate.package_name))
            .and_then(|krate| self.lib_roots.get(&krate.manifest))
        {
            Some(lib)
        } else if let Some(dependency) = dependency() {
            self.lib_roots
                .get(&dependency.to_manifest)
                .copied()
                .or_else(|| {
                    nodes.iter().position(|node| {
                        node.crate_manifest() == Some(&dependency.to_manifest)
                            && node.parent().is_none()
                    })
                })
        } else if krate.is_some_and(|krate| krate.dep_idents.get(first) == Some(&None))
            || matches!(first, "std" | "core" | "alloc" | "proc_macro" | "test")
        {
            return Prefix::Outcome(Target::External);
        } else if let Some(imported) = scoped().filter(|_| plain) {
            if !imported.is_module {
                return Prefix::Imported {
                    name: imported.item_name.clone(),
                    remaining: clean,
                    target: imported.target,
                    unverified: imported.unverified,
                };
            }
            Some(imported.target)
        } else if plain && node.has_local_decl(first) {
            return Prefix::Module {
                current: at,
                remaining: clean,
            };
        } else if self.cargo.crates.is_empty() && plain {
            return Prefix::Outcome(Target::External);
        } else {
            return unresolved(None);
        };
        let Some(current) = start else {
            return unresolved(None);
        };
        Self::walk_prefix_segments(nodes, at, clean, current, index)
    }

    fn walk_prefix_segments<'segments>(
        nodes: &[&ModNode],
        at: usize,
        clean: &'segments [String],
        mut current: usize,
        mut index: usize,
    ) -> Prefix<'segments> {
        while let Some(segment) = clean.get(index) {
            if segment == "self" || segment == "*" {
                index += 1;
                continue;
            }
            let here = nodes[current];
            let child = here
                .child(segment)
                .or_else(|| here.reexported_module(segment));
            current = match child {
                Some(child) => child,
                None => {
                    if let Some(reason) = here.unmodelled_child(segment) {
                        return Prefix::Outcome(Target::Unresolved(Some(reason.to_string())));
                    }
                    let Some(imported) = here.imported(segment).filter(|imp| imp.is_module) else {
                        break;
                    };
                    let is_ancestor =
                        std::iter::successors(Some(at), |&module| nodes[module].parent())
                            .any(|module| module == current);
                    if !is_ancestor {
                        return Prefix::Outcome(Target::Unresolved(None));
                    }
                    imported.target
                }
            };
            index += 1;
        }
        Prefix::Module {
            current,
            remaining: &clean[index.min(clean.len())..],
        }
    }

    fn enum_suffix(
        nodes: &[&ModNode],
        origin: usize,
        origin_enum: &str,
        exported: &str,
        remaining: &[String],
        target: usize,
    ) -> Target {
        let variants = nodes[origin].enum_variants(origin_enum);
        if let Some(variants) = variants
            && remaining.len() == 2
            && (remaining[1] == "*" || variants.contains(&remaining[1]))
        {
            return Target::Item {
                name: exported.to_string(),
                target,
            };
        }
        Target::Unresolved(Some(match variants {
            Some(_) => format!(
                "{} is not a variant of enum {origin_enum}",
                remaining[1..].join("::")
            ),
            None => format!("{} is not a known module or enum", remaining.join("::")),
        }))
    }

    fn item_suffix(&self, nodes: &[&ModNode], at: usize, mut remaining: &[String]) -> Target {
        if remaining.len() >= 2 && remaining.last().is_some_and(|last| last == "self") {
            remaining = &remaining[..remaining.len() - 1];
        }
        let Some(symbol) = remaining.first() else {
            return Target::Module(at);
        };
        let node = nodes[at];
        let item = || Target::Item {
            name: symbol.clone(),
            target: at,
        };
        if node.has_local_decl(symbol) {
            return if remaining.len() == 1 {
                item()
            } else {
                Self::enum_suffix(nodes, at, symbol, symbol, remaining, at)
            };
        }
        if node.parent().is_none()
            && self
                .root_macros
                .get(&at)
                .is_some_and(|macros| macros.contains(symbol))
        {
            return if remaining.len() == 1 {
                item()
            } else {
                Target::Unresolved(None)
            };
        }
        if node.imported(symbol).is_some() {
            if remaining.len() == 1 {
                return item();
            }
            return match imported_origin(nodes, at, symbol) {
                Some(found) if found.unverified => Target::Unverified {
                    name: found.item,
                    target: at,
                },
                Some(found) => {
                    Self::enum_suffix(nodes, found.origin, &found.item, symbol, remaining, at)
                }
                None => Target::Unresolved(None),
            };
        }
        if node.reexports_external(symbol) {
            return item();
        }
        if node.has_glob_reexport() || node.has_item_macro() {
            return Target::Unverified {
                name: symbol.clone(),
                target: at,
            };
        }
        Target::Unresolved(Some(format!("{symbol} is not a known module or item")))
    }

    pub(super) fn resolve(
        &self,
        nodes: &[&ModNode],
        at: usize,
        segments: &[String],
        scope: &str,
    ) -> Target {
        match self.prefix(nodes, at, segments, scope) {
            Prefix::Outcome(outcome) => outcome,
            Prefix::Imported {
                name,
                remaining,
                target,
                unverified,
            } => {
                if unverified && remaining.len() == 1 {
                    return Target::Unverified { name, target };
                }
                let mut path = vec![name];
                path.extend_from_slice(remaining.get(1..).unwrap_or_default());
                self.item_suffix(nodes, target, &path)
            }
            Prefix::Module { current, remaining } => self.item_suffix(nodes, current, remaining),
        }
    }
}
