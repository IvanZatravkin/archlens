use archlens_core::diagram::model::Site;
use archlens_engine::snapshot::js_locale_cmp;
use archlens_types::languages::{COMPILER_PROVIDER, is_declaration_file};
use archlens_types::ts_types::EngineRelation;
use indexmap::{IndexMap, IndexSet};

use crate::facts::{ChangedLines, ReportFacts, changed_lines};
use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::{FlowSide, ReportOmittedLink};

use super::index::{CallSideIndex, attr};
use super::render::is_shader_anchor;
use super::scope::{BoxScope, BoxScopeResult, entity_owned_by_scope, owns_location};
use super::targets::target_matches_box;

const MAX_OMITTED_SAMPLES: usize = 3;

// @topic report-claim-checking
/// What `collectOmittedCallLinks` accepts as the changed-file restriction.
pub enum ChangedScope<'a> {
    Files(&'a IndexSet<String>),
    Facts(&'a ReportFacts<'a>),
}

fn is_site_changed(
    file: &str,
    line: u32,
    side: FlowSide,
    changed: Option<&ChangedScope<'_>>,
) -> bool {
    match changed {
        None => false,
        Some(ChangedScope::Files(files)) => files.contains(file),
        Some(ChangedScope::Facts(facts)) => match changed_lines(facts, side, file) {
            ChangedLines::All => true,
            ChangedLines::Unknown => match side {
                FlowSide::Head => facts.by_head.contains_key(file),
                FlowSide::Base => facts.by_base.contains_key(file),
            },
            ChangedLines::Lines(lines) => lines.contains(&line),
        },
    }
}

/// The only box in `candidates`, if there is exactly one.
fn only<'a>(mut candidates: impl Iterator<Item = &'a String>) -> Option<&'a String> {
    let first = candidates.next()?;
    candidates.next().is_none().then_some(first)
}

fn unique_owning_box<'a>(
    relation: &EngineRelation,
    index: &CallSideIndex<'_>,
    scopes: &'a BoxScopeResult,
) -> Option<&'a String> {
    let drawn = || scopes.boxes.iter().filter(|(_, scope)| !scope.overlapping);
    let owns_site = |scope: &BoxScope| {
        entity_owned_by_scope(&relation.from, scope) || owns_location(&relation.location, scope)
    };
    if drawn().any(|(_, scope)| owns_site(scope)) {
        return only(
            drawn()
                .filter(|(_, scope)| owns_site(scope))
                .map(|(id, _)| id),
        );
    }
    let enclosing = index
        .enclosing_callable_by_entity
        .get(relation.from.as_str())?;
    only(
        drawn()
            .filter(|(_, scope)| entity_owned_by_scope(enclosing, scope))
            .map(|(id, _)| id),
    )
}

/// Boxes today's `!fromBox` and `!toBox` take for no box: the authored id is missing, `null`,
/// `0`, `false` or empty. Scopes hold ids as text, which can't tell these from a name.
fn unnamed_boxes(picture: &RawMap) -> IndexSet<String> {
    let boxes = picture.get("boxes").and_then(Raw::as_list);
    boxes
        .into_iter()
        .flat_map(|list| &list.items)
        .map(|element| element.as_map().and_then(|map| map.get("id")))
        .filter(|id| !id.is_some_and(Raw::truthy))
        .map(js_string)
        .collect()
}

// @topic report-claim-checking
/// Resolved internal TypeScript call links between drawn boxes that have no drawn arrow.
pub fn collect_omitted_call_links(
    picture: &RawMap,
    drawn_arrow_pairs: &IndexSet<String>,
    index: &CallSideIndex<'_>,
    scopes: &BoxScopeResult,
    changed: Option<ChangedScope<'_>>,
) -> Vec<ReportOmittedLink> {
    let mut grouped: IndexMap<(&String, &String), Vec<&EngineRelation>> = IndexMap::new();
    // tested after the one matching box is found, so that no other box can take its place
    let unnamed = unnamed_boxes(picture);

    for &relation in &index.all_call_relations {
        if relation.provider != COMPILER_PROVIDER
            || is_shader_anchor(&relation.location.file)
            || !relation.resolved
            || relation.external == Some(true)
            || attr(relation, "targetFile").is_some_and(is_declaration_file)
        {
            continue;
        }
        let Some(from) =
            unique_owning_box(relation, index, scopes).filter(|from| !unnamed.contains(*from))
        else {
            continue;
        };
        let to = only(
            scopes
                .boxes
                .iter()
                .filter(|(id, scope)| {
                    !scope.overlapping && target_matches_box(relation, id, index, scopes)
                })
                .map(|(id, _)| id),
        );
        let Some(to) = to.filter(|to| *to != from && !unnamed.contains(*to)) else {
            continue;
        };
        if drawn_arrow_pairs.contains(&format!("{from}\0{to}")) {
            continue;
        }
        grouped.entry((from, to)).or_default().push(relation);
    }

    let mut omitted: Vec<ReportOmittedLink> = grouped
        .into_iter()
        .map(|((from, to), mut relations)| {
            relations.sort_by(|a, b| {
                js_locale_cmp(&a.location.file, &b.location.file)
                    .then(a.location.line.cmp(&b.location.line))
            });
            let distinct: IndexSet<(&str, u32)> = relations
                .iter()
                .map(|r| (r.location.file.as_str(), r.location.line))
                .collect();
            let changed_sites = relations
                .iter()
                .filter(|r| {
                    is_site_changed(
                        &r.location.file,
                        r.location.line,
                        scopes.side,
                        changed.as_ref(),
                    )
                })
                .count();
            ReportOmittedLink {
                from: from.clone(),
                to: to.clone(),
                sites: relations.len(),
                samples: distinct
                    .into_iter()
                    .take(MAX_OMITTED_SAMPLES)
                    .map(|(file, line)| Site {
                        file: file.to_string(),
                        line,
                    })
                    .collect(),
                changed_sites,
                changed: changed_sites > 0,
            }
        })
        .collect();

    omitted.sort_by(|a, b| {
        b.sites
            .cmp(&a.sites)
            .then_with(|| js_locale_cmp(&a.from, &b.from))
            .then_with(|| js_locale_cmp(&a.to, &b.to))
    });
    omitted
}
