use archlens_core::js::js_trim;
use archlens_types::languages::{LanguageEntry, SyntacticLanguage};
use archlens_types::ts_types::{EngineEntity, EngineRelation};
use indexmap::{IndexMap, IndexSet};

use crate::engine_symbol::strip_package_prefix;
use archlens_report_model::records::{ResolvedAnchor, syntactic_proof_for};

use super::index::{CallSideIndex, attr, overlaps_anchor, subkind};
use super::limits::{
    check_anchor_file_integrity, check_provider_limits, file_matches_language, unchecked_collection,
};
use super::scope::{BoxScope, BoxScopeResult, entity_owned_by_scope, lies_in_scope};
use super::verdict::{ArrowCallCheckResult, label, no_match_fault, passed, unchecked};

pub(super) fn places(anchors: &[&ResolvedAnchor]) -> String {
    anchors
        .iter()
        .map(|anchor| format!("{}:{}", anchor.file, anchor.line))
        .collect::<Vec<_>>()
        .join(", ")
}

pub(super) fn files_of<'a>(anchors: &[&'a ResolvedAnchor]) -> IndexSet<&'a str> {
    anchors.iter().map(|anchor| anchor.file.as_str()).collect()
}

pub(super) fn joined(files: &IndexSet<&str>) -> String {
    files.iter().copied().collect::<Vec<_>>().join(", ")
}

fn trimmed(text: &Option<String>) -> Option<&str> {
    text.as_deref().map(js_trim).filter(|text| !text.is_empty())
}

/// The call sites of `provider` on the anchored lines, in anchor order and repeated per anchor.
fn call_sites<'e>(
    provider: &str,
    anchors: &[&ResolvedAnchor],
    index: &CallSideIndex<'e>,
) -> Vec<&'e EngineEntity> {
    let mut found = Vec::new();
    for anchor in anchors {
        let sites = index.sites_by_file.get(anchor.file.as_str());
        found.extend(sites.into_iter().flatten().filter(|site| {
            site.provider == provider
                && subkind(site) == "call"
                && overlaps_anchor(&site.location, anchor)
        }));
    }
    found
}

pub(super) fn check_syntactic_call_arrow(
    language: SyntacticLanguage,
    from_box_id: &str,
    to_box_id: &str,
    anchors: &[&ResolvedAnchor],
    index: &CallSideIndex<'_>,
    scopes: &BoxScopeResult,
) -> ArrowCallCheckResult {
    let lang = language.as_str();
    if let Some(hit) = check_anchor_file_integrity(&files_of(anchors), lang, index) {
        return unchecked_collection(&hit, false);
    }

    let mut sites: IndexMap<&str, &EngineEntity> = call_sites(lang, anchors, index)
        .into_iter()
        .map(|site| (site.id.as_str(), site))
        .collect();
    if sites.is_empty() {
        return no_match_fault(format!(
            "no {} call sites at anchored lines ({})",
            language.label(),
            places(anchors)
        ));
    }

    let from_scope = scopes.boxes.get(from_box_id);
    sites.retain(|_, site| lies_in_scope(&site.id, &site.location, from_scope));
    if sites.is_empty() {
        return outside_from(from_box_id, anchors);
    }

    let (matched, refusals) = syntactic_site_results(lang, &sites, to_box_id, index, scopes);
    if matched > 0 {
        let level = syntactic_proof_for(language);
        let detail = format!(
            "{}: {matched} syntactic call(s) matching {to_box_id}",
            label(level)
        );
        return passed(level, detail, matched);
    }

    syntactic_refusal(language, refusals)
}

/// The calls are on the anchored lines, but none of them is code of the arrow's source box.
pub(super) fn outside_from(from_box_id: &str, anchors: &[&ResolvedAnchor]) -> ArrowCallCheckResult {
    unchecked(
        "outside-from",
        &format!(
            "no anchored call is inside {from_box_id} ({}); anchor the arrow at a call in the code of {from_box_id}, or widen the anchor of that box",
            places(anchors)
        ),
    )
}

fn syntactic_site_results(
    lang: &str,
    sites: &IndexMap<&str, &EngineEntity>,
    to_box_id: &str,
    index: &CallSideIndex<'_>,
    scopes: &BoxScopeResult,
) -> (usize, Vec<(String, String)>) {
    let to_scope = scopes.boxes.get(to_box_id);
    let mut refusals: Vec<(String, String)> = Vec::new();
    let mut matched = 0;
    for &site in sites.values() {
        let callee = trimmed(&site.name)
            .or_else(|| trimmed(&site.text))
            .unwrap_or("call");
        let relations: Vec<&EngineRelation> = index
            .call_relations_by_file
            .get(site.location.file.as_str())
            .into_iter()
            .flatten()
            .copied()
            .filter(|r| {
                r.kind == "calls"
                    && r.from == site.id
                    && r.provider == lang
                    && r.certainty == "syntax"
            })
            .collect();
        if relations.is_empty() {
            refusals.push((
                "unresolved".to_string(),
                format!("{callee} has no syntax call relation"),
            ));
            continue;
        }

        for relation in relations {
            let reason = attr(relation, "reason");
            let detail = attr(relation, "detail").map(str::to_string);
            let external = relation.external == Some(true);
            match relation.to.as_deref().filter(|target| !target.is_empty()) {
                Some(to) if relation.resolved && !external => {
                    let target = index.entities_by_id.get(to);
                    if let (Some(target), Some(scope)) = (target, to_scope)
                        && (entity_owned_by_scope(&target.id, scope)
                            || (target.kind == "module"
                                && scope.files.contains(&target.location.file)))
                    {
                        matched += 1;
                        continue;
                    }
                    let name = target
                        .and_then(|t| t.qualified_name.as_deref().or(t.name.as_deref()))
                        .or_else(|| attr(relation, "targetQualifiedName"))
                        .unwrap_or(to);
                    let file = target
                        .map(|t| t.location.file.as_str())
                        .or_else(|| attr(relation, "targetFile"))
                        .unwrap_or("an unavailable file");
                    refusals.push((
                        "unresolved".to_string(),
                        format!("{callee} resolves to {name} in {file}, outside {to_box_id}"),
                    ));
                }
                _ if external => {
                    let reason = reason.unwrap_or("external");
                    let detail = detail
                        .unwrap_or_else(|| format!("{callee} is not code of this repository"));
                    refusals.push((reason.to_string(), detail));
                }
                _ => refusals.push((
                    reason.unwrap_or("unresolved").to_string(),
                    detail.unwrap_or_else(|| format!("{callee} could not be resolved")),
                )),
            }
        }
    }
    (matched, refusals)
}

fn syntactic_refusal(
    language: SyntacticLanguage,
    refusals: Vec<(String, String)>,
) -> ArrowCallCheckResult {
    const PRECEDENCE: &[&str] = &[
        "ambiguous",
        "reassigned",
        "conditional-import",
        "star-import",
        "unresolved",
        "dynamic",
        "external",
        "builtin",
        "dispatch",
    ];
    let best = PRECEDENCE
        .iter()
        .copied()
        .find(|reason| refusals.iter().any(|(r, _)| r == *reason))
        .or_else(|| refusals.first().map(|(r, _)| r.as_str()))
        .unwrap_or("unresolved");
    let summary = if best == "dispatch" {
        language.dispatch_limit().to_string()
    } else {
        let details: IndexSet<&str> = refusals
            .iter()
            .filter(|(reason, _)| reason == best)
            .map(|(_, detail)| detail.as_str())
            .collect();
        let mut summary = details
            .iter()
            .take(3)
            .copied()
            .collect::<Vec<_>>()
            .join("; ");
        if details.len() > 3 {
            summary.push_str(&format!("; {} more", details.len() - 3));
        }
        summary
    };
    unchecked(best, &summary)
}
fn matches_callee_name(declaration: &EngineEntity, call_name: &str) -> bool {
    if call_name.is_empty() {
        return false;
    }
    if declaration.name.as_deref() == Some(call_name) {
        return true;
    }
    declaration.qualified_name.as_deref().is_some_and(|name| {
        name == call_name
            || name
                .strip_suffix(call_name)
                .is_some_and(|rest| rest.ends_with('.') || rest.ends_with("::"))
    })
}

/// Name-only matching for languages whose syntax cannot prove a call's target.
pub(super) fn check_generic_tree_sitter_call_arrow(
    entry: &LanguageEntry,
    to_box_id: &str,
    anchors: &[&ResolvedAnchor],
    index: &CallSideIndex<'_>,
    scopes: &BoxScopeResult,
) -> ArrowCallCheckResult {
    if let Some(hit) = check_anchor_file_integrity(&files_of(anchors), entry.id, index) {
        return unchecked_collection(&hit, false);
    }

    let sites = call_sites(entry.id, anchors, index);
    if sites.is_empty() {
        let places = places(anchors);
        if entry.bare_calls_ambiguous() {
            return unchecked(
                "bare-call-ambiguous",
                &format!(
                    "{} bare calls without arguments are syntactically indistinguishable from identifiers ({places})",
                    entry.display_name
                ),
            );
        }
        return no_match_fault(format!(
            "no {} call sites at anchored lines ({places})",
            entry.display_name
        ));
    }

    let to_scope = scopes.boxes.get(to_box_id);
    let (matches, observed, dynamic) = generic_matches(&sites, to_scope, index);
    if !matches.is_empty() {
        return unchecked(
            "name-only",
            &format!(
                "Name-only match (not verified): {} (generic syntax cannot prove call target)",
                matches.join(", ")
            ),
        );
    }

    let target_files: IndexSet<&str> = to_scope
        .into_iter()
        .flat_map(|scope| &scope.files)
        .map(String::as_str)
        .filter(|file| file_matches_language(file, entry.id))
        .collect();
    let target_limit = if target_files.is_empty() {
        None
    } else {
        check_provider_limits(&target_files, &IndexSet::new(), entry.id, index)
    };
    let suffix = target_limit
        .as_ref()
        .map(|hit| format!("; {}", hit.detail()))
        .unwrap_or_default();
    if observed.is_empty() {
        let expressions = if dynamic.is_empty() {
            format!("{} call site(s)", sites.len())
        } else {
            joined(&dynamic)
        };
        return unchecked(
            "unresolved",
            &format!(
                "dynamic/indexed {} call expression [{expressions}] cannot be statically matched to {to_box_id}{suffix}",
                entry.display_name
            ),
        );
    }
    let summary: Vec<&str> = observed.iter().chain(&dynamic).copied().collect();
    unchecked(
        target_limit.map_or("unresolved", |hit| hit.reason()),
        &format!(
            "observed {} call(s) [{}], no matching declaration name in {to_box_id} (generic syntax does not resolve imports/aliases){suffix}",
            entry.display_name,
            summary.join(", ")
        ),
    )
}

fn generic_matches<'a>(
    sites: &[&'a EngineEntity],
    to_scope: Option<&BoxScope>,
    index: &CallSideIndex<'_>,
) -> (Vec<String>, IndexSet<&'a str>, IndexSet<&'a str>) {
    let mut matches: Vec<String> = Vec::new();
    let mut seen_matches: IndexSet<(&str, &str)> = IndexSet::new();
    let mut observed: IndexSet<&str> = IndexSet::new();
    let mut dynamic: IndexSet<&str> = IndexSet::new();

    for &site in sites {
        // An empty name stays unresolved; only an absent one falls back to the text.
        let call_name = site
            .name
            .as_deref()
            .or(site.text.as_deref())
            .map(js_trim)
            .unwrap_or_default();
        if call_name.is_empty() {
            if let Some(expression) = trimmed(&site.text) {
                dynamic.insert(expression);
            }
            continue;
        }
        observed.insert(call_name);
        let Some(scope) = to_scope else {
            continue;
        };
        for file in &scope.files {
            let declarations = index.declarations_by_file.get(file.as_str());
            for &declaration in declarations.into_iter().flatten() {
                if !entity_owned_by_scope(&declaration.id, scope)
                    || !matches_callee_name(declaration, call_name)
                    || !seen_matches.insert((call_name, declaration.id.as_str()))
                {
                    continue;
                }
                let raw_label = declaration
                    .qualified_name
                    .as_deref()
                    .or(declaration.name.as_deref())
                    .unwrap_or(call_name);
                let symbol = declaration
                    .qualified_name
                    .as_deref()
                    .and_then(|name| strip_package_prefix(declaration, name))
                    .unwrap_or_else(|| raw_label.to_string());
                matches.push(format!(
                    "{call_name} -> {symbol} at {}:{}",
                    declaration.location.file, declaration.location.line
                ));
            }
        }
    }
    (matches, observed, dynamic)
}
