//! Rust declarations, members, fact sites and their containment relations.

use std::collections::HashMap;

use serde_json::{Map, Value};

use super::architecture::{Facts, Item};
use super::emit::{Graph, at_line, entity, id_of, limit};
use super::modules::{Loaded, Module};
use super::syntax::Span;
use archlens_types::ts_types::EngineEntity;

struct EmittedSite<'a> {
    file: &'a str,
    span: Span,
    parent_site: Option<String>,
    owner_identity: Option<&'a str>,
    id: String,
}

fn emit_item(
    item: &Item,
    file: &str,
    kind: &str,
    name_in_id: &str,
    module_cfg_test: bool,
) -> EngineEntity {
    let id = id_of(kind, file, name_in_id, item.span.line, item.span.column);
    let mut attrs = item.attrs.clone();
    let in_cfg_test = item.in_cfg_test || module_cfg_test;
    attrs.insert("inCfgTest".to_string(), in_cfg_test.into());
    let location = item.span.location(file);
    let mut found = entity(kind, Some(item.subkind), id, location, attrs);
    found.name = Some(item.name.clone());
    found
}

pub(super) fn emit_architecture(graph: &mut Graph, loaded: &Loaded, facts: &[(&String, Facts)]) {
    let modules: HashMap<&str, &Module> = loaded
        .modules
        .iter()
        .map(|module| (module.file.as_str(), module))
        .collect();
    let targets = module_targets(loaded);
    let owners = emit_items(graph, &modules, &targets, facts);
    emit_item_containment(graph, &owners, facts);
    let (sites, initializers) = emit_fact_sites(graph, facts);
    emit_site_containment(graph, &owners, &sites, &initializers);
    emit_fact_limits_and_attrs(graph, facts);
}

fn module_targets(loaded: &Loaded) -> HashMap<(&str, &str), Map<String, Value>> {
    let mut targets = HashMap::new();
    for module in &loaded.modules {
        for (at, target) in &module.submodule_targets {
            targets
                .entry((module.file.as_str(), at.as_str()))
                .or_insert_with(Map::new)
                .insert("targetFile".to_string(), target.as_str().into());
        }
    }
    targets
}

fn emit_items<'a>(
    graph: &mut Graph,
    modules: &HashMap<&str, &Module>,
    targets: &HashMap<(&str, &str), Map<String, Value>>,
    facts: &'a [(&String, Facts)],
) -> HashMap<(&'a str, &'a str), String> {
    let mut owners = HashMap::new();
    for (file, facts) in facts {
        let file = file.as_str();
        let cfg_test = graph.module_is_cfg_test(file);
        let module_path = modules
            .get(file)
            .and_then(|module| module.module_path.as_deref());
        for declaration in &facts.declarations {
            let item = &declaration.item;
            let top = item.parent_qualified_name.is_none() && declaration.module_path.is_empty();
            let qualified = if top {
                &item.name
            } else {
                &item.qualified_name
            };
            let mut found = emit_item(item, file, "declaration", qualified, cfg_test);
            found.exported = Some(declaration.exported);
            found.qualified_name = (*qualified != item.name).then(|| qualified.clone());
            if let Some(Value::Object(attrs)) = &mut found.attrs {
                if item.subkind == "namespace" && attrs["inline"] != true {
                    let at = format!("{}:{}", item.span.line, item.span.column);
                    if let Some(target) = targets.get(&(file, at.as_str())) {
                        attrs.extend(target.clone());
                    }
                }
                if let Some(path) = module_path.filter(|_| declaration.module_path_known) {
                    let joined = [path, &declaration.module_path]
                        .into_iter()
                        .filter(|part| !part.is_empty())
                        .collect::<Vec<_>>()
                        .join("::");
                    attrs.insert("modulePath".to_string(), joined.into());
                }
            }
            owners.insert((file, item.identity.as_str()), found.id.clone());
            graph.push_entity(found);
        }
        for member in &facts.members {
            let mut found = emit_item(member, file, "member", &member.qualified_name, cfg_test);
            found.qualified_name = Some(member.qualified_name.clone());
            owners.insert((file, member.identity.as_str()), found.id.clone());
            graph.push_entity(found);
        }
    }
    owners
}

fn parent_id(
    graph: &Graph,
    owners: &HashMap<(&str, &str), String>,
    file: &str,
    identity: Option<&str>,
) -> Option<String> {
    identity
        .and_then(|identity| owners.get(&(file, identity)).cloned())
        .or_else(|| graph.module_id(file))
}

fn emit_item_containment(
    graph: &mut Graph,
    owners: &HashMap<(&str, &str), String>,
    facts: &[(&String, Facts)],
) {
    for (file, facts) in facts {
        let file = file.as_str();
        let declarations = facts
            .declarations
            .iter()
            .map(|declaration| &declaration.item);
        for item in declarations.chain(&facts.members) {
            let id = &owners[&(file, item.identity.as_str())];
            if let Some(owner) = parent_id(graph, owners, file, item.parent_identity.as_deref()) {
                graph.contain(&owner, id, item.span.location(file));
            }
        }
    }
}

fn emit_fact_sites<'a>(
    graph: &mut Graph,
    facts: &'a [(&String, Facts)],
) -> (Vec<EmittedSite<'a>>, HashMap<(&'a str, String), String>) {
    let mut sites = Vec::new();
    let mut initializers = HashMap::new();
    for (file, facts) in facts {
        let file = file.as_str();
        let cfg_test = graph.module_is_cfg_test(file);
        for site in &facts.sites {
            let mut attrs = site.attrs.clone();
            attrs.insert(
                "inCfgTest".to_string(),
                (site.in_cfg_test || cfg_test).into(),
            );
            let id = graph.push_site(site.kind, file, site.span, site.text.clone(), attrs);
            if site.kind == "initializer" {
                let key = Facts::initializer_key(site.span);
                initializers.insert((file, key), id.clone());
            }
            sites.push(EmittedSite {
                file,
                span: site.span,
                parent_site: site.parent_site.clone(),
                owner_identity: site.owner_identity.as_deref(),
                id,
            });
        }
    }
    (sites, initializers)
}

fn emit_site_containment(
    graph: &mut Graph,
    owners: &HashMap<(&str, &str), String>,
    sites: &[EmittedSite<'_>],
    initializers: &HashMap<(&str, String), String>,
) {
    for site in sites {
        let owner = site
            .parent_site
            .as_ref()
            .and_then(|key| initializers.get(&(site.file, key.clone())).cloned())
            .or_else(|| parent_id(graph, owners, site.file, site.owner_identity));
        if let Some(owner) = owner {
            graph.contain(&owner, &site.id, site.span.location(site.file));
        }
    }
}

fn emit_fact_limits_and_attrs(graph: &mut Graph, facts: &[(&String, Facts)]) {
    for (file, facts) in facts {
        for (detail, families) in &facts.limits {
            let location = Some(at_line(file, 0, 0));
            let found = limit("not-collected", detail.clone(), location);
            graph.push_limit(found, families);
        }
        if graph.module_id(file.as_str()).is_some() {
            graph.extend_module_attrs(file, facts.module_attrs.clone());
        }
    }
}
