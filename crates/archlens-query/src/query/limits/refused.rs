use std::collections::HashSet;

use archlens_engine::graph::limits::{limit, location};
use archlens_engine::snapshot::js_locale_cmp;
use archlens_types::{EngineLimit, EngineRelation};
use indexmap::IndexMap;
use serde_json::Value;

use super::super::store::Store;

fn relation_reason(relation: &EngineRelation) -> Option<&str> {
    relation.attrs.as_ref()?.get("reason")?.as_str()
}

pub(in crate::query) fn is_refused(relation: &EngineRelation) -> bool {
    relation.kind == "calls" && !relation.resolved && relation_reason(relation).is_some()
}

/// A refused call that names another callee cannot reach the target.
pub(in crate::query) fn names_another(
    relation: &EngineRelation,
    target: Option<&str>,
    names: Option<&HashSet<&str>>,
) -> bool {
    let callee = relation
        .attrs
        .as_ref()
        .and_then(|a| a.get("calleeName"))
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty());
    match (callee, target) {
        (Some(callee), Some(target)) => callee != target,
        (Some(callee), None) => names.is_some_and(|names| !names.contains(callee)),
        (None, _) => false,
    }
}

struct RefusedSite<'a> {
    file: &'a str,
    line: u32,
    column: u32,
    to_text: &'a str,
    reason: &'a str,
}

fn compare_sites(a: &RefusedSite<'_>, b: &RefusedSite<'_>) -> std::cmp::Ordering {
    js_locale_cmp(a.file, b.file)
        .then(a.line.cmp(&b.line))
        .then(a.column.cmp(&b.column))
        .then_with(|| js_locale_cmp(a.to_text, b.to_text))
        .then_with(|| js_locale_cmp(a.reason, b.reason))
}

/// One limit per provider for the call sites it refused.
pub(in crate::query) fn refused_limit(
    store: &Store<'_>,
    provider: &str,
    index: usize,
    label: &str,
    relations: &[&EngineRelation],
) -> Option<EngineLimit> {
    let mut sites: IndexMap<&str, RefusedSite<'_>> = IndexMap::new();
    for relation in relations.iter().filter(|r| r.provider == provider) {
        let (Some(site), Some(reason)) = (store.get(&relation.from), relation_reason(relation))
        else {
            continue;
        };
        if site.kind != "site" {
            continue;
        }
        let row = RefusedSite {
            file: &site.location.file,
            line: site.location.line,
            column: site.location.column,
            to_text: relation
                .to_text
                .as_deref()
                .or(site.text.as_deref())
                .unwrap_or_default(),
            reason,
        };
        if sites
            .get(site.id.as_str())
            .is_none_or(|previous| compare_sites(&row, previous).is_lt())
        {
            sites.insert(&site.id, row);
        }
    }
    let mut sorted: Vec<RefusedSite<'_>> = sites.into_values().collect();
    sorted.sort_by(compare_sites);
    let first = sorted.first()?;
    let mut counts: IndexMap<&str, usize> = IndexMap::new();
    for site in &sorted {
        *counts.entry(site.reason).or_default() += 1;
    }
    counts.sort_by(|a, _, b, _| js_locale_cmp(a, b));
    let reasons: Vec<String> = counts
        .iter()
        .map(|(reason, count)| format!("{reason} {count}"))
        .collect();
    let places: Vec<String> = sorted
        .iter()
        .take(5)
        .map(|s| {
            format!(
                "{}:{}:{} {} ({})",
                s.file, s.line, s.column, s.to_text, s.reason
            )
        })
        .collect();
    let more = if sorted.len() > 5 {
        format!(", and {} more", sorted.len() - 5)
    } else {
        String::new()
    };
    let detail = format!(
        "{provider} refused {} call site{} that may reach the target ({}) at step {}, {label}: {}{more}; the count is only a lower bound",
        sorted.len(),
        if sorted.len() == 1 { "" } else { "s" },
        reasons.join(", "),
        index + 1,
        places.join(", ")
    );
    Some(EngineLimit {
        location: Some(location(first.file, first.line, first.column)),
        ..limit(provider, "unresolved-call", detail)
    })
}
