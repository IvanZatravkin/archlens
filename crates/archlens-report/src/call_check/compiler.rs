use archlens_types::languages::SyntacticLanguage;
use archlens_types::languages::{
    COMPILER_PROVIDER, Collector, LanguageEntry, is_compiler_source, language_for_path,
};
use archlens_types::ts_types::EngineRelation;
use indexmap::{IndexMap, IndexSet};

use crate::facts::SideFacts;
use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::{ArrowProofLevel, FlowSide, ResolvedAnchor};

use super::index::{CallSideIndex, overlaps_anchor};
use super::limits::{
    check_anchor_file_integrity, check_provider_limits, file_unresolved_limit,
    unchecked_collection, unchecked_limit,
};
use super::scope::{BoxScope, BoxScopeResult, lies_in_scope};
use super::syntax::{
    check_generic_tree_sitter_call_arrow, check_syntactic_call_arrow, files_of, joined,
    outside_from, places,
};
use super::targets::{
    has_indirect_callback_reference, is_concrete_callable_outside_to_box, target_matches_box,
};
use super::verdict::{
    ArrowCallCheckResult, label, no_match_fault, passed, unchecked, unchecked_message,
};

/// `arrow.kind ?? fallback`, as printed.
pub(super) fn kind_text(arrow: &RawMap, fallback: &str) -> String {
    match arrow.get("kind") {
        None | Some(Raw::Null) => fallback.to_string(),
        kind => js_string(kind),
    }
}

pub(super) fn overlapping_scope(
    from_box_id: &str,
    to_box_id: &str,
    scopes: &BoxScopeResult,
) -> bool {
    [from_box_id, to_box_id].into_iter().any(|id| {
        scopes.overlapping_boxes.contains(id)
            || scopes.boxes.get(id).is_some_and(|scope| scope.overlapping)
    })
}

pub(super) fn ambiguous_scope(from_box_id: &str, to_box_id: &str) -> ArrowCallCheckResult {
    unchecked(
        "ambiguous-scope",
        &format!("ambiguous overlapping box scope on {from_box_id} -> {to_box_id}"),
    )
}

pub(super) fn scope_files(scope: Option<&BoxScope>) -> impl Iterator<Item = &str> {
    scope
        .into_iter()
        .flat_map(|scope| &scope.files)
        .map(String::as_str)
}

pub(super) fn side_anchors(anchors: &[ResolvedAnchor], side: FlowSide) -> Vec<&ResolvedAnchor> {
    anchors
        .iter()
        .filter(|anchor| anchor.side == side)
        .collect()
}

pub(super) fn typescript_overlapping<'a, 'e>(
    by_file: &'a IndexMap<&'e str, Vec<&'e EngineRelation>>,
    anchor: &'a ResolvedAnchor,
) -> impl Iterator<Item = &'e EngineRelation> + 'a {
    by_file
        .get(anchor.file.as_str())
        .into_iter()
        .flatten()
        .copied()
        .filter(|r| r.provider == COMPILER_PROVIDER && overlaps_anchor(&r.location, anchor))
}

pub(super) fn compiler_targets(
    relation: &EngineRelation,
    box_id: &str,
    index: &CallSideIndex<'_>,
    scopes: &BoxScopeResult,
) -> bool {
    relation.resolved
        && relation.certainty == "compiler"
        && target_matches_box(relation, box_id, index, scopes)
}

pub(super) fn plural(count: usize) -> &'static str {
    if count == 1 { "" } else { "s" }
}

// @topic report-claim-checking
/// Verify a picture arrow against call-graph facts and box scopes.
pub fn check_picture_arrow_call(
    arrow: &RawMap,
    from_box_id: &str,
    to_box_id: &str,
    arrow_anchors: &[ResolvedAnchor],
    index: &CallSideIndex<'_>,
    scopes: &BoxScopeResult,
    side_facts: Option<&SideFacts>,
) -> ArrowCallCheckResult {
    let kind = arrow.get("kind").and_then(Raw::as_str);
    if kind != Some("call") {
        if let (Some(kind @ ("message" | "transfer")), Some(alias)) = (
            kind,
            arrow.get("message").filter(|message| message.truthy()),
        ) {
            let message = side_facts.and_then(|facts| {
                facts
                    .messages
                    .iter()
                    .find(|m| alias.as_str() == Some(m.alias.as_str()))
            });
            if let Some(message) = message
                && message.link.movement.contains("transfer") == (kind == "transfer")
            {
                let level = ArrowProofLevel::VerifiedMessage;
                let detail = format!(
                    "{}: {} ({})",
                    label(level),
                    message.alias,
                    message.link.movement
                );
                return passed(level, detail, 1);
            }
        }
        return unchecked(
            "unbacked",
            &format!("unbacked {} arrow", kind_text(arrow, "non-call")),
        );
    }

    if overlapping_scope(from_box_id, to_box_id, scopes) {
        return ambiguous_scope(from_box_id, to_box_id);
    }
    let from_scope = scopes.boxes.get(from_box_id);
    let to_scope = scopes.boxes.get(to_box_id);

    let anchors = side_anchors(arrow_anchors, index.side);
    let languages: Vec<&LanguageEntry> = anchors
        .iter()
        .filter_map(|anchor| language_for_path(&anchor.file))
        .collect();
    let is_wgsl_file = |file: &str| {
        language_for_path(file).is_some_and(|entry| entry.collector == Collector::Wgsl)
    };
    let is_wgsl = languages
        .iter()
        .any(|entry| entry.collector == Collector::Wgsl)
        || (anchors.is_empty()
            && scope_files(from_scope)
                .chain(scope_files(to_scope))
                .any(is_wgsl_file));
    if is_wgsl {
        return unchecked_message(
            "no call-fact provider",
            "WGSL call arrow not checked: no call-fact provider".to_string(),
        );
    }

    if anchors.is_empty() {
        return unchecked(
            "unanchored",
            &format!("no anchor at {}", index.side.as_str()),
        );
    }

    if let Some(language) = SyntacticLanguage::ALL.iter().copied().find(|&language| {
        languages
            .iter()
            .any(|entry| entry.syntactic == Some(language))
    }) {
        return check_syntactic_call_arrow(
            language,
            from_box_id,
            to_box_id,
            &anchors,
            index,
            scopes,
        );
    }

    check_typescript_call_arrow(
        (from_box_id, to_box_id),
        &anchors,
        &languages,
        index,
        scopes,
        (from_scope, to_scope),
    )
}

fn check_typescript_call_arrow(
    (from_box_id, to_box_id): (&str, &str),
    anchors: &[&ResolvedAnchor],
    languages: &[&LanguageEntry],
    index: &CallSideIndex<'_>,
    scopes: &BoxScopeResult,
    (from_scope, to_scope): (Option<&BoxScope>, Option<&BoxScope>),
) -> ArrowCallCheckResult {
    let anchor_files = files_of(anchors);
    if let Some(entry) = languages.iter().find(|entry| entry.tree_sitter.is_some()) {
        return check_generic_tree_sitter_call_arrow(entry, to_box_id, anchors, index, scopes);
    }

    let has_typescript = anchors
        .iter()
        .any(|anchor| is_compiler_source(&anchor.file));
    if let Some(entry) = languages.iter().find(|entry| !entry.supports_anchors())
        && !has_typescript
    {
        if let Some(hit) = check_anchor_file_integrity(&anchor_files, entry.id, index) {
            return unchecked_collection(&hit, true);
        }
        return unchecked(
            "no-provider",
            &format!(
                "not collected ({} files exist but no grammar is installed)",
                entry.display_name
            ),
        );
    }

    if !has_typescript {
        return unchecked(
            "no-provider",
            &format!("no call-fact provider for {}", joined(&anchor_files)),
        );
    }

    if let Some(hit) = check_anchor_file_integrity(&anchor_files, COMPILER_PROVIDER, index) {
        return unchecked_limit(&hit);
    }

    let relevant_files: IndexSet<&str> = anchor_files
        .iter()
        .copied()
        .chain(scope_files(from_scope))
        .chain(scope_files(to_scope))
        .collect();

    let mut overlapping: Vec<&EngineRelation> = anchors
        .iter()
        .flat_map(|&anchor| typescript_overlapping(&index.call_relations_by_file, anchor))
        .collect();
    let anchored = !overlapping.is_empty();
    overlapping.retain(|r| lies_in_scope(&r.from, &r.location, from_scope));
    if anchored && overlapping.is_empty() {
        return outside_from(from_box_id, anchors);
    }

    let matched = overlapping
        .iter()
        .filter(|r| compiler_targets(r, to_box_id, index, scopes))
        .count();
    if matched > 0 {
        let level = ArrowProofLevel::VerifiedTs;
        let detail = format!(
            "{}: {matched} call{} targeting {to_box_id}",
            label(level),
            plural(matched)
        );
        return passed(level, detail, matched);
    }

    if overlapping.is_empty() {
        return no_match_fault(format!(
            "no call or construct sites at anchored lines ({})",
            places(anchors)
        ));
    }

    let unresolved_call = overlapping
        .iter()
        .any(|r| !r.resolved || has_indirect_callback_reference(r, to_box_id, index, scopes, None));
    if !unresolved_call
        && overlapping
            .iter()
            .all(|r| is_concrete_callable_outside_to_box(r, index))
    {
        return no_match_fault(format!(
            "anchored call(s) resolve to concrete targets outside {to_box_id}"
        ));
    }

    if let Some(hit) =
        check_provider_limits(&relevant_files, &anchor_files, COMPILER_PROVIDER, index)
    {
        return unchecked_limit(&hit);
    }

    let unresolved_limit = file_unresolved_limit(&anchor_files, index);
    if unresolved_call {
        return unchecked(
            "unresolved",
            "unresolved call or indirect callback reference",
        );
    }
    if let Some(limit) = unresolved_limit {
        return unchecked("unresolved", &limit.detail);
    }

    unchecked(
        "dispatch",
        &format!("call targets non-concrete or dynamic dispatch outside {to_box_id}"),
    )
}
