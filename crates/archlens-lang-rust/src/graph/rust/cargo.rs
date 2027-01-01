use std::collections::HashMap;

use serde_json::{Map, Value, json};

use crate::rust::cargo_facts::{Cargo, Dependency};
use archlens_types::ts_types::EngineLocation;

use super::emit::{Graph, at_line, entity, id_of, limit, object, relation};

pub(super) const CARGO_FAMILIES: [&str; 6] = [
    "crates",
    "dependencies",
    "package:crate",
    "package:external",
    "extension",
    "extension:cargo-lint",
];

pub(super) fn emit_cargo(graph: &mut Graph, cargo: &Cargo) {
    let crates = emit_crates(graph, cargo);
    let memberships = assign_module_crates(graph, cargo, &crates);
    emit_crate_dependencies(graph, cargo, &crates);
    emit_external_dependencies(graph, cargo, &crates);
    emit_module_memberships(graph, memberships);
    emit_lints(graph, cargo, &crates);
    emit_limits(graph, cargo);
}

fn emit_crates<'a>(graph: &mut Graph, cargo: &'a Cargo) -> HashMap<&'a str, (String, &'a str)> {
    let mut crates = HashMap::new();
    for krate in &cargo.crates {
        let id = id_of("package", &krate.manifest, &krate.id, krate.line, 1);
        let attrs = object(json!({
            "directory": krate.directory,
            "externalDependencies": krate.external,
            "hasLints": krate.has_lints,
            "lintsInherited": krate.lints_inherited,
        }));
        let location = at_line(&krate.manifest, krate.line, 1);
        let mut package = entity("package", Some("crate"), id.clone(), location, attrs);
        package.name = Some(krate.id.clone());
        package.qualified_name = Some(krate.id.clone());
        crates.insert(krate.manifest.as_str(), (id, krate.id.as_str()));
        graph.push_entity(package);
    }
    crates
}

fn assign_module_crates<'a>(
    graph: &mut Graph,
    cargo: &'a Cargo,
    crates: &HashMap<&'a str, (String, &'a str)>,
) -> Vec<(String, String, EngineLocation)> {
    let mut memberships = Vec::new();
    for file in graph.module_files() {
        let found = cargo
            .crates
            .iter()
            .filter(|krate| {
                krate.directory.is_empty()
                    || file
                        .strip_prefix(krate.directory.as_str())
                        .is_some_and(|rest| rest.starts_with('/'))
            })
            .rev()
            .max_by_key(|krate| krate.directory.len());
        let Some(krate) = found else {
            continue;
        };
        let (crate_id, name) = &crates[krate.manifest.as_str()];
        if let Some((module_id, location)) = graph.assign_module_crate(&file, name, crate_id) {
            memberships.push((crate_id.clone(), module_id, location));
        }
    }
    memberships
}

fn emit_crate_dependencies(
    graph: &mut Graph,
    cargo: &Cargo,
    crates: &HashMap<&str, (String, &str)>,
) {
    for dependency in &cargo.dependencies {
        let from = crates.get(dependency.from_manifest.as_str());
        let to = crates.get(dependency.to_manifest.as_str());
        let (Some((from, _)), Some((to, _))) = (from, to) else {
            continue;
        };
        let location = at_line(&dependency.from_manifest, dependency.line, 1);
        let mut found = relation("crate-dependency", from, to, location);
        found.attrs = Some(Value::Object(dependency_attrs(dependency)));
        graph.push_relation(found);
    }
}

fn emit_external_dependencies(
    graph: &mut Graph,
    cargo: &Cargo,
    crates: &HashMap<&str, (String, &str)>,
) {
    let mut externals: HashMap<&str, String> = HashMap::new();
    for external in &cargo.externals {
        let dependency = &external.dependency;
        let Some((from, _)) = crates.get(dependency.from_manifest.as_str()) else {
            continue;
        };
        let name = external.package_name.as_str();
        let to = externals.entry(name).or_insert_with(|| {
            let id = id_of("package", "<external>", name, 1, 1);
            let attrs = object(json!({
                "declaredIn": dependency.from_manifest,
                "external": true,
                "packageName": name,
            }));
            let location = at_line("<external>", 1, 1);
            let mut package = entity("package", Some("external"), id.clone(), location, attrs);
            package.name = Some(name.to_string());
            package.qualified_name = Some(name.to_string());
            graph.push_entity(package);
            id
        });
        let location = at_line(&dependency.from_manifest, dependency.line, 1);
        let mut found = relation("crate-dependency", from, to, location);
        found.external = Some(true);
        let mut attrs = dependency_attrs(dependency);
        attrs.insert("alias".to_string(), dependency.alias.as_str().into());
        attrs.insert("targetName".to_string(), name.into());
        found.attrs = Some(Value::Object(attrs));
        graph.push_relation(found);
    }
}

fn emit_module_memberships(graph: &mut Graph, memberships: Vec<(String, String, EngineLocation)>) {
    for (crate_id, module_id, location) in memberships {
        graph.contain(&crate_id, &module_id, location);
    }
}

fn emit_lints(graph: &mut Graph, cargo: &Cargo, crates: &HashMap<&str, (String, &str)>) {
    for lint in &cargo.lints {
        let krate = lint.crate_id.as_deref();
        let scope = if lint.workspace {
            format!("workspace:{}::{}", lint.tool, lint.lint)
        } else {
            format!(
                "crate:{}:{}::{}",
                krate.unwrap_or_default(),
                lint.tool,
                lint.lint
            )
        };
        let id = id_of("extension", &lint.manifest, &scope, lint.line, 1);
        let mut attrs = object(json!({
            "inherited": lint.inherited,
            "level": lint.level,
            "lint": lint.lint,
            "scope": if lint.workspace { "workspace" } else { "crate" },
            "tool": lint.tool,
        }));
        if let Some(krate) = krate {
            attrs.insert("crate".to_string(), krate.into());
        }
        if let Some(priority) = lint.priority {
            attrs.insert("priority".to_string(), number(priority));
        }
        let location = at_line(&lint.manifest, lint.line, 1);
        let mut found = entity(
            "extension",
            Some("cargo-lint"),
            id.clone(),
            location.clone(),
            attrs,
        );
        found.name = Some(lint.lint.clone());
        found.qualified_name = Some(format!("{}::{}", lint.tool, lint.lint));
        if !lint.workspace
            && let Some((owner, _)) = crates.get(lint.manifest.as_str())
        {
            graph.contain(owner, &id, location);
        }
        graph.push_entity(found);
    }
}

fn emit_limits(graph: &mut Graph, cargo: &Cargo) {
    for found in &cargo.limits {
        let location = Some(at_line(&found.file, found.line.unwrap_or(0), 0));
        let found = limit(&found.kind, found.detail.clone(), location);
        graph.push_limit(found, &CARGO_FAMILIES);
    }
}

fn dependency_attrs(dependency: &Dependency) -> Map<String, Value> {
    let mut attrs = object(json!({ "dependencyKind": dependency.kind }));
    if let Some(platform) = &dependency.platform {
        attrs.insert("platform".to_string(), platform.as_str().into());
    }
    if let Some(features) = &dependency.optional {
        attrs.insert("optional".to_string(), true.into());
        attrs.insert("features".to_string(), features.join(",").into());
    }
    attrs
}

/// A TOML number as JavaScript prints it: whole values have no decimal point.
fn number(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() < 9e15 {
        json!(value as i64)
    } else {
        json!(value)
    }
}
