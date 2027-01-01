//! arch-engine `tree-sitter/normalise`: file facts as engine entities, relations and limits.

use std::collections::{HashMap, HashSet};

use serde_json::json;

use super::TreeSitterLanguage;
use super::collect::{Definition, Fact, FileFacts, ParentRef};
use super::node::site_id_of;
use super::python;
use archlens_types::EngineSnapshot;
use archlens_types::graph::{LimitScope, ProviderOutput};
use archlens_types::ts_types::{EngineEntity, EngineLimit, EngineLocation, EngineRelation};

const COLLECTED_FAMILIES: [&str; 7] = [
    "module",
    "declaration",
    "member",
    "site",
    "site:call",
    "site:import",
    "site:literal",
];

/// What the Python resolver adds.
const PYTHON_FAMILIES: [&str; 2] = ["imports", "relation:calls"];

fn id_of(provider: &str, kind: &str, file: &str, name: &str, line: u32, column: u32) -> String {
    format!("{provider}:{kind}:{file}#{name}@{line}:{column}")
}

fn definition_id(provider: &str, definition: &Definition) -> String {
    let at = &definition.location;
    id_of(
        provider,
        definition.entity_kind,
        &at.file,
        &definition.qualified_name,
        at.line,
        at.column,
    )
}

fn parent_id(provider: &str, file: &str, parent: &ParentRef) -> String {
    id_of(
        provider,
        parent.entity_kind,
        file,
        &parent.qualified_name,
        parent.line,
        parent.column,
    )
}

fn top_level(facts: &[Fact]) -> impl Iterator<Item = &Definition> {
    facts.iter().filter_map(|fact| match fact {
        Fact::Definition(d) if d.entity_kind == "declaration" && d.parent.is_none() => Some(d),
        _ => None,
    })
}

/// The directory, the package and the type name a Go receiver is looked up by.
fn go_key(file: &str, package: &str, name: &str) -> (String, String, String) {
    let directory = file
        .rsplit_once('/')
        .map_or(".", |(directory, _)| directory);
    (directory.to_string(), package.to_string(), name.to_string())
}

fn entity(provider: &str, id: String, kind: &str, location: EngineLocation) -> EngineEntity {
    EngineEntity {
        id,
        kind: kind.to_string(),
        subkind: None,
        provider: provider.to_string(),
        name: None,
        qualified_name: None,
        exported: None,
        location,
        certainty: "syntax".to_string(),
        text: None,
        attrs: None,
    }
}

fn contains(provider: &str, from: String, to: String, location: EngineLocation) -> EngineRelation {
    EngineRelation {
        kind: "contains".to_string(),
        from,
        to: Some(to),
        to_text: None,
        external: None,
        site: None,
        provider: provider.to_string(),
        location,
        certainty: "syntax".to_string(),
        resolved: true,
        attrs: None,
    }
}

fn limit(provider: &str, kind: &str, detail: String, location: EngineLocation) -> EngineLimit {
    EngineLimit {
        provider: provider.to_string(),
        kind: kind.to_string(),
        detail,
        location: Some(location),
        relation: None,
        target_file: None,
        type_only: None,
        path_kind: None,
        ..EngineLimit::default()
    }
}

pub(super) fn normalise(
    language: TreeSitterLanguage,
    file_facts: Vec<FileFacts>,
    universe: Vec<String>,
    snapshot: &EngineSnapshot,
) -> ProviderOutput {
    let provider = language.entry().id;
    let is_go = language == TreeSitterLanguage::Go;
    let is_python = language == TreeSitterLanguage::Python;
    let mut collected: Vec<&str> = COLLECTED_FAMILIES.to_vec();
    if is_python {
        collected.extend(PYTHON_FAMILIES);
    }
    let parse_error_families: Vec<String> = collected.iter().map(ToString::to_string).collect();
    let mut output = ProviderOutput {
        provider: provider.to_string(),
        collected: collected.iter().map(ToString::to_string).collect(),
        ..ProviderOutput::default()
    };

    let captured: HashSet<&str> = file_facts.iter().map(|facts| facts.file.as_str()).collect();
    let mut modules: HashMap<String, String> = HashMap::new();
    for file in universe
        .iter()
        .filter(|file| captured.contains(file.as_str()))
    {
        let id = id_of(provider, "module", file, "<module>", 1, 1);
        let location = EngineLocation {
            file: file.clone(),
            line: 1,
            column: 1,
            end_line: None,
            end_column: None,
        };
        modules.insert(file.clone(), id.clone());
        output.entities.push(EngineEntity {
            name: Some(file.rsplit('/').next().unwrap_or(file).to_string()),
            qualified_name: Some(file.clone()),
            subkind: Some("source".to_string()),
            ..entity(provider, id, "module", location)
        });
    }

    let mut go_types: HashMap<(String, String, String), Vec<String>> = HashMap::new();
    if is_go {
        for facts in &file_facts {
            let Some(package) = &facts.package_name else {
                continue;
            };
            for definition in top_level(&facts.facts).filter(|d| d.subkind == "type") {
                go_types
                    .entry(go_key(&facts.file, package, &definition.name))
                    .or_default()
                    .push(definition_id(provider, definition));
            }
        }
    }

    let mut orphans: Vec<(&str, usize, Vec<String>)> = Vec::new();
    for facts in &file_facts {
        let file = facts.file.as_str();
        if let Some(error) = &facts.error {
            output
                .limit_families
                .insert(output.limits.len(), parse_error_families.clone());
            let whole_file = EngineLocation {
                file: file.to_string(),
                line: 0,
                column: 0,
                end_line: None,
                end_column: None,
            };
            output
                .limits
                .push(limit(provider, "parse-error", error.clone(), whole_file));
        }
        let module = modules.get(file);
        normalise_file_facts(
            provider,
            facts,
            module,
            is_go,
            &go_types,
            &mut output,
            &mut orphans,
        );
    }
    for (file, index, mut subjects) in orphans {
        subjects.extend(modules.get(file).cloned());
        output.limit_scopes.insert(
            index,
            LimitScope {
                families: vec!["member".to_string()],
                subjects: Some(subjects),
                paths: None,
            },
        );
    }

    if is_python {
        normalise_python(provider, &file_facts, &modules, snapshot, &mut output);
    }
    output.universe = universe;
    output
}

fn normalise_file_facts<'a>(
    provider: &str,
    facts: &'a FileFacts,
    module: Option<&String>,
    is_go: bool,
    go_types: &HashMap<(String, String, String), Vec<String>>,
    output: &mut ProviderOutput,
    orphans: &mut Vec<(&'a str, usize, Vec<String>)>,
) {
    let file = facts.file.as_str();
    let mut by_name: HashMap<&str, Vec<&Definition>> = HashMap::new();
    for definition in top_level(&facts.facts) {
        by_name
            .entry(&definition.name)
            .or_default()
            .push(definition);
    }
    for fact in &facts.facts {
        match fact {
            Fact::Definition(definition) => {
                let id = definition_id(provider, definition);
                output.entities.push(EngineEntity {
                    attrs: (definition.entity_kind == "member")
                        .then(|| json!({ "qualifiedName": definition.qualified_name })),
                    name: Some(definition.name.clone()),
                    exported: definition.exported,
                    qualified_name: Some(definition.qualified_name.clone()),
                    subkind: Some(definition.subkind.clone()),
                    ..entity(
                        provider,
                        id.clone(),
                        definition.entity_kind,
                        definition.location.clone(),
                    )
                });
                let mut from = definition
                    .parent
                    .as_ref()
                    .map(|parent| parent_id(provider, file, parent));
                if from.is_none()
                    && let Some(owner) = &definition.owner_name
                {
                    let named = by_name.get(owner.as_str()).map_or(&[][..], Vec::as_slice);
                    if is_go {
                        let owners: Vec<String> = match &facts.package_name {
                            Some(package) => go_types
                                .get(&go_key(file, package, owner))
                                .cloned()
                                .unwrap_or_default(),
                            None => named
                                .iter()
                                .filter(|d| d.subkind == "type")
                                .map(|d| definition_id(provider, d))
                                .collect(),
                        };
                        if let [only] = owners.as_slice() {
                            from = Some(only.clone());
                        } else {
                            orphans.push((file, output.limits.len(), owners));
                            output.limits.push(limit(
                                provider,
                                "not-collected",
                                format!(
                                    "Go receiver method '{owner}.{}' in '{file}' has no unique receiver declaration in its package directory",
                                    definition.name
                                ),
                                definition.location.clone(),
                            ));
                        }
                    } else if let [only] = named {
                        from = Some(definition_id(provider, only));
                    }
                }
                if let Some(from) = from.or_else(|| module.cloned()) {
                    output.relations.push(contains(
                        provider,
                        from,
                        id,
                        definition.location.clone(),
                    ));
                }
            }
            Fact::Site(site) => {
                let id = site_id_of(provider, site.subkind, &site.location);
                output.entities.push(EngineEntity {
                    attrs: site
                        .receiver
                        .as_ref()
                        .map(|receiver| json!({ "receiver": receiver })),
                    name: site.name.clone(),
                    subkind: Some(site.subkind.to_string()),
                    text: Some(site.text.clone()),
                    ..entity(provider, id.clone(), "site", site.location.clone())
                });
                let from = match &site.parent {
                    Some(parent) => Some(parent_id(provider, file, parent)),
                    None => module.cloned(),
                };
                if let Some(from) = from {
                    output
                        .relations
                        .push(contains(provider, from, id, site.location.clone()));
                }
            }
        }
    }
}

fn normalise_python(
    provider: &str,
    file_facts: &[FileFacts],
    modules: &HashMap<String, String>,
    snapshot: &EngineSnapshot,
    output: &mut ProviderOutput,
) {
    let files: Vec<_> = file_facts
        .iter()
        .map(|facts| (facts.file.as_str(), facts.python.as_ref()))
        .collect();
    let relations = python::resolve(&files, &output.entities, modules, snapshot);
    for relation in &relations {
        if relation.kind != "imports" || relation.resolved || relation.external == Some(true) {
            continue;
        }
        let detail = relation
            .attrs
            .as_ref()
            .and_then(|attrs| attrs["detail"].as_str())
            .map_or_else(
                || {
                    format!(
                        "unresolved import '{}'",
                        relation.to_text.as_deref().unwrap_or("")
                    )
                },
                str::to_string,
            );
        output
            .limit_families
            .insert(output.limits.len(), vec!["imports".to_string()]);
        output.limits.push(EngineLimit {
            relation: Some("imports".to_string()),
            ..limit(
                provider,
                "unresolved-import",
                detail,
                relation.location.clone(),
            )
        });
    }
    output.relations.extend(relations);
}
