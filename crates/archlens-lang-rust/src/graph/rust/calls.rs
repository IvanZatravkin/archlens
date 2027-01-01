//! Syntactic call relations resolved against the emitted Rust entities.

use std::collections::HashMap;

use serde_json::{Map, Value, json};

use super::emit::relation;
use super::uses::{CallResolution, Outcome, Resolved};
use archlens_types::ts_types::{EngineEntity, EngineRelation};

struct Targets<'a> {
    modules: HashMap<&'a str, &'a EngineEntity>,
    named: HashMap<(&'a str, &'a str), Vec<&'a EngineEntity>>,
}

pub(super) fn build_call_relations(
    entities: &[EngineEntity],
    resolved: &Resolved,
) -> Vec<EngineRelation> {
    let by_end: HashMap<(&str, (u32, u32)), &CallResolution> = resolved
        .calls
        .iter()
        .map(|call| ((call.file.as_str(), call.end), call))
        .collect();
    let targets = target_indexes(entities);
    entities
        .iter()
        .filter(|site| site.kind == "site" && site.subkind.as_deref() == Some("call"))
        .map(|site| {
            let file = site.location.file.as_str();
            let fact = site
                .location
                .end_line
                .zip(site.location.end_column)
                .and_then(|end| by_end.get(&(file, end)).copied());
            resolve_call(site, fact, &targets)
        })
        .collect()
}

fn target_indexes(entities: &[EngineEntity]) -> Targets<'_> {
    let mut modules = HashMap::new();
    let mut named = HashMap::new();
    for found in entities {
        let file = found.location.file.as_str();
        match found.kind.as_str() {
            "module" => {
                modules.entry(file).or_insert(found);
            }
            "declaration" | "member" => {
                if let Some(name) = &found.name {
                    named
                        .entry((file, name.as_str()))
                        .or_insert_with(Vec::new)
                        .push(found);
                }
            }
            _ => {}
        }
    }
    Targets { modules, named }
}

fn resolve_call(
    site: &EngineEntity,
    fact: Option<&CallResolution>,
    targets: &Targets<'_>,
) -> EngineRelation {
    let text = site.text.clone().unwrap_or_default();
    let mut found = relation("calls", &site.id, "", site.location.clone());
    found.to = None;
    let mut attrs = Map::new();
    let unresolved_text = fact.map_or(text, |fact| fact.text.clone());
    let detail = fact.and_then(|fact| fact.detail.clone());
    let target = match fact.map(|fact| &fact.outcome) {
        Some(Outcome::External) => {
            set(&mut attrs, "reason", "external".into());
            found.external = Some(true);
            None
        }
        Some(Outcome::Resolved { file, name }) => {
            resolved_target(file, name, &detail, targets, &mut found, &mut attrs)
        }
        other => {
            unresolved_target(other, fact, &mut found, &mut attrs);
            None
        }
    };
    add_outcome_detail(fact, &detail, &mut attrs);
    found.to_text = target.is_none().then_some(unresolved_text);
    found.to = target;
    found.attrs = Some(Value::Object(attrs));
    found
}

fn resolved_target(
    file: &str,
    name: &str,
    detail: &Option<String>,
    targets: &Targets<'_>,
    found: &mut EngineRelation,
    attrs: &mut Map<String, Value>,
) -> Option<String> {
    let declared = targets
        .named
        .get(&(file, name))
        .map_or(&[][..], Vec::as_slice);
    let target = match declared {
        [only] => {
            let qualified = only.qualified_name.as_deref().or(only.name.as_deref());
            set(attrs, "targetFile", file.into());
            set(attrs, "targetName", name.into());
            set(
                attrs,
                "targetQualifiedName",
                json!(qualified.unwrap_or(name)),
            );
            Some(only.id.clone())
        }
        [] => match targets.modules.get(file) {
            Some(module) => {
                set(attrs, "targetFile", file.into());
                set(attrs, "targetName", name.into());
                Some(module.id.clone())
            }
            None => {
                found.resolved = false;
                set(attrs, "reason", "unresolved".into());
                None
            }
        },
        many => {
            found.resolved = false;
            set(attrs, "reason", "ambiguous".into());
            set(attrs, "candidateCount", many.len().into());
            None
        }
    };
    if target.is_none()
        && let Some(detail) = detail
    {
        set(attrs, "detail", detail.as_str().into());
    }
    target
}

fn unresolved_target(
    other: Option<&Outcome>,
    fact: Option<&CallResolution>,
    found: &mut EngineRelation,
    attrs: &mut Map<String, Value>,
) {
    found.resolved = false;
    let reason = match other {
        Some(Outcome::Dispatch) => "dispatch",
        Some(Outcome::Ambiguous(_)) => "ambiguous",
        _ => "unresolved",
    };
    set(attrs, "reason", reason.into());
    if let Some(Outcome::Ambiguous(count)) = other {
        set(attrs, "candidateCount", (*count).into());
    }
    if matches!(other, Some(Outcome::Dispatch))
        && let Some(name) = fact
            .and_then(|fact| fact.method_name.as_deref())
            .filter(|name| !name.is_empty())
    {
        set(attrs, "calleeName", name.into());
    }
}

fn add_outcome_detail(
    fact: Option<&CallResolution>,
    detail: &Option<String>,
    attrs: &mut Map<String, Value>,
) {
    if matches!(
        fact.map(|fact| &fact.outcome),
        Some(Outcome::External | Outcome::Dispatch | Outcome::Unresolved | Outcome::Ambiguous(_))
    ) && let Some(detail) = detail
    {
        set(attrs, "detail", detail.as_str().into());
    }
}

fn set(attrs: &mut Map<String, Value>, key: &str, value: Value) {
    attrs.insert(key.to_string(), value);
}
