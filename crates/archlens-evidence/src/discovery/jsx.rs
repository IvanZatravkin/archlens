//! External JSX rows from compiler-resolved JSX relations.

use std::collections::{HashMap, HashSet};

use archlens_types::graph::ProviderOutput;
use archlens_types::{EngineEntity, EngineRelation};
use serde_json::{Map, Value, json};

use super::{
    Capture, EXTERNAL_JSX, REL_CONTAINS, REL_IMPORTS, REL_JSX, attr_str, gap, is_ts_provider,
};

type EntityIndex<'a> = HashMap<&'a str, &'a EngineEntity>;
type Owners<'a> = HashMap<&'a str, &'a EngineEntity>;
type JsxEdges<'a> = HashMap<&'a str, Vec<&'a EngineRelation>>;
type ImportSpecs = HashMap<String, HashMap<String, HashSet<String>>>;

pub(super) fn collect_external_jsx(
    capture: &Capture<'_>,
    output: &mut ProviderOutput,
    seen: &mut HashSet<String>,
) {
    let (owners, edges, import_specs) = index_jsx(capture);
    for site in capture
        .code
        .iter()
        .filter(|p| is_ts_provider(&p.provider))
        .flat_map(|p| &p.entities)
    {
        if site.kind != "site"
            || site.subkind.as_deref() != Some("jsx")
            || site
                .attrs
                .as_ref()
                .and_then(|a| a.get("intrinsic"))
                .and_then(Value::as_bool)
                == Some(true)
        {
            continue;
        }
        let relations = edges
            .get(site.id.as_str())
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        if relations
            .iter()
            .any(|edge| edge.to.is_some() && edge.external != Some(true))
        {
            continue;
        }
        collect_external_site(site, relations, &owners, &import_specs, output, seen);
    }
}

fn index_jsx<'a>(capture: &Capture<'a>) -> (Owners<'a>, JsxEdges<'a>, ImportSpecs) {
    let mut entities: EntityIndex<'a> = HashMap::new();
    let mut owners: Owners<'a> = HashMap::new();
    let mut edges: JsxEdges<'a> = HashMap::new();
    let mut import_specs: ImportSpecs = HashMap::new();
    for entity in capture
        .code
        .iter()
        .filter(|p| is_ts_provider(&p.provider))
        .flat_map(|p| &p.entities)
    {
        entities.insert(entity.id.as_str(), entity);
    }
    for relation in capture
        .code
        .iter()
        .filter(|p| is_ts_provider(&p.provider))
        .flat_map(|p| &p.relations)
    {
        if relation.kind == REL_CONTAINS {
            if let (Some(site), Some(&owner)) =
                (relation.to.as_deref(), entities.get(relation.from.as_str()))
            {
                owners.insert(site, owner);
            }
        } else if relation.kind == REL_JSX {
            edges
                .entry(relation.from.as_str())
                .or_default()
                .push(relation);
        } else if relation.kind == REL_IMPORTS {
            let Some(module) = entities.get(relation.from.as_str()) else {
                continue;
            };
            let Some(specifier) = attr_str(&relation.attrs, "specifier") else {
                continue;
            };
            let Some(package) = attr_str(&relation.attrs, "packageName") else {
                continue;
            };
            import_specs
                .entry(module.location.file.clone())
                .or_default()
                .entry(package.to_string())
                .or_default()
                .insert(specifier.to_string());
        }
    }
    (owners, edges, import_specs)
}

fn collect_external_site(
    site: &EngineEntity,
    edges: &[&EngineRelation],
    owners: &Owners<'_>,
    import_specs: &ImportSpecs,
    output: &mut ProviderOutput,
    seen: &mut HashSet<String>,
) {
    let external: Vec<_> = edges
        .iter()
        .copied()
        .filter(|edge| edge.external == Some(true))
        .collect();
    if external.len() != 1 {
        let label = match site_operand(site, edges) {
            Some(operand) => format!("JSX site {} ({operand})", site.id),
            None => format!("JSX site {}", site.id),
        };
        let reason = if external.is_empty() {
            "has no compiler-resolved external target."
        } else {
            "has multiple compiler-resolved external targets."
        };
        gap(
            output,
            &[EXTERNAL_JSX],
            Some(&site.location.file),
            Some(&site.id),
            format!("{label} {reason}"),
        );
        return;
    }
    let edge = external[0];
    let operand = site
        .text
        .as_deref()
        .or_else(|| attr_str(&edge.attrs, "targetName"))
        .unwrap_or("");
    let Some((name, package, certainty)) =
        external_target(edge, operand, &site.location.file, import_specs)
    else {
        gap(
            output,
            &[EXTERNAL_JSX],
            Some(&site.location.file),
            Some(&site.id),
            format!(
                "JSX site {} ({operand}) has no package identity in its compiler target.",
                site.id
            ),
        );
        return;
    };
    let row_id = format!("{}:{}", EXTERNAL_JSX.provider, site.id);
    if !seen.insert(row_id.clone()) {
        return;
    }
    let mut attrs = Map::new();
    attrs.insert("joinKey".into(), json!(site.id));
    attrs.insert("package".into(), json!(package));
    let component = owners
        .get(site.id.as_str())
        .and_then(|owner| match owner.kind.as_str() {
            "declaration" => owner.name.as_deref().filter(|name| !name.is_empty()),
            "member" => owner
                .qualified_name
                .as_deref()
                .or(owner.name.as_deref())
                .filter(|name| !name.is_empty()),
            _ => None,
        });
    if let Some(component) = component {
        attrs.insert("component".into(), json!(component));
    } else {
        gap(
            output,
            &[EXTERNAL_JSX],
            Some(&site.location.file),
            Some(&row_id),
            format!(
                "External JSX site {} ({name} from {package}) has no enclosing component.",
                site.id
            ),
        );
    }
    output.entities.push(EngineEntity {
        id: row_id,
        provider: EXTERNAL_JSX.provider.into(),
        kind: "extension".into(),
        subkind: Some(EXTERNAL_JSX.kind.into()),
        name: Some(name),
        qualified_name: None,
        exported: None,
        location: site.location.clone(),
        certainty,
        text: None,
        attrs: Some(Value::Object(attrs)),
    });
}

fn external_target(
    edge: &EngineRelation,
    operand: &str,
    file: &str,
    import_specs: &ImportSpecs,
) -> Option<(String, String, String)> {
    if attr_str(&edge.attrs, "targetFile").is_none()
        && let Some((name, package)) = import_external(edge, operand)
    {
        return Some((name, package, edge.certainty.clone()));
    }
    let (name, package, trimmed) = compiler_external(edge, operand)?;
    let package = attr_str(&edge.attrs, "specifier")
        .filter(|spec| !spec.is_empty())
        .map(str::to_string)
        .or_else(|| {
            import_specs
                .get(file)
                .and_then(|by_package| by_package.get(&package))
                .filter(|specifiers| specifiers.len() == 1)
                .and_then(|specifiers| specifiers.iter().next())
                .filter(|spec| specifier_matches_target(spec, &trimmed))
                .cloned()
        })
        .unwrap_or(package);
    Some((name, package, "compiler".into()))
}

fn import_external(edge: &EngineRelation, operand: &str) -> Option<(String, String)> {
    let raw = attr_str(&edge.attrs, "specifier")
        .filter(|spec| !spec.is_empty())
        .or_else(|| attr_str(&edge.attrs, "packageName").filter(|pkg| !pkg.is_empty()))?;
    if raw.starts_with("typescript/lib/") {
        return None;
    }
    let _ = package_of(raw)?;
    Some((component_name(edge, operand)?, raw.to_string()))
}

fn component_name(edge: &EngineRelation, operand: &str) -> Option<String> {
    attr_str(&edge.attrs, "targetName")
        .filter(|name| !name.is_empty() && *name != "default")
        .or((!operand.is_empty() && operand != "default").then_some(operand))
        .map(str::to_string)
}

fn compiler_external(edge: &EngineRelation, operand: &str) -> Option<(String, String, String)> {
    let target = attr_str(&edge.attrs, "targetFile").or_else(|| {
        edge.to_text
            .as_deref()?
            .split_once('#')
            .map(|(file, _)| file)
    })?;
    let trimmed = target
        .rfind("node_modules/")
        .map_or(target, |index| &target[index + 13..]);
    if trimmed.starts_with("typescript/lib/") {
        return None;
    }
    let package = package_of(trimmed)?;
    let name = component_name(edge, operand)?;
    Some((name, package, trimmed.to_string()))
}

fn specifier_matches_target(specifier: &str, trimmed_target: &str) -> bool {
    trimmed_target
        .strip_prefix(specifier)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/') || rest.starts_with('.'))
}

fn package_of(target: &str) -> Option<String> {
    if target.is_empty()
        || target.starts_with(['.', '/', '#'])
        || target.starts_with("node:")
        || target.starts_with("<external>")
    {
        return None;
    }
    let mut parts = target.split('/');
    let first = parts.next().filter(|part| !part.is_empty())?;
    if first.starts_with('@') {
        Some(format!(
            "{first}/{}",
            parts.next().filter(|part| !part.is_empty())?
        ))
    } else {
        Some(first.to_string())
    }
}

fn site_operand<'a>(site: &'a EngineEntity, edges: &[&'a EngineRelation]) -> Option<&'a str> {
    site.text
        .as_deref()
        .filter(|text| !text.is_empty())
        .or_else(|| {
            edges.iter().copied().find_map(|edge| {
                attr_str(&edge.attrs, "targetName").filter(|name| !name.is_empty())
            })
        })
}
