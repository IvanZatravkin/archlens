use archlens_types::languages::{
    COMPILER_PROVIDER, Collector, is_compiler_source, native_anchor_collector,
};
use archlens_types::ts_types::EngineRelation;
use indexmap::IndexSet;

use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::records::{ArrowProofLevel, ResolvedAnchor};

use super::compiler::{
    ambiguous_scope, compiler_targets, kind_text, overlapping_scope, scope_files, side_anchors,
    typescript_overlapping,
};
use super::index::CallSideIndex;
use super::limits::{
    check_anchor_file_integrity, check_provider_limits, file_unresolved_limit, unchecked_limit,
};
use super::scope::{BoxScopeResult, entity_owned_by_scope};
use super::syntax::{files_of, joined, places};
use super::targets::{has_indirect_callback_reference, is_concrete_callable_outside_to_box};
use super::verdict::{
    ArrowCallCheckResult, label, no_match_fault, passed, unchecked, unchecked_message,
};

pub(super) fn is_shader_anchor(path: &str) -> bool {
    native_anchor_collector(path) == Some(Collector::Wgsl)
}

// @topic report-claim-checking
/// Verify a render arrow against compiler-resolved JSX component relations.
pub fn check_picture_arrow_render(
    arrow: &RawMap,
    from_box_id: &str,
    to_box_id: &str,
    arrow_anchors: &[ResolvedAnchor],
    index: &CallSideIndex<'_>,
    scopes: &BoxScopeResult,
) -> ArrowCallCheckResult {
    if arrow.get("kind").and_then(Raw::as_str) != Some("render") {
        return unchecked(
            "unbacked",
            &format!("unbacked {} arrow", kind_text(arrow, "non-render")),
        );
    }

    if overlapping_scope(from_box_id, to_box_id, scopes) {
        return ambiguous_scope(from_box_id, to_box_id);
    }
    let from_scope = scopes.boxes.get(from_box_id);
    let to_scope = scopes.boxes.get(to_box_id);

    let anchors = side_anchors(arrow_anchors, index.side);
    let is_wgsl = anchors.iter().any(|a| is_shader_anchor(&a.file))
        || (anchors.is_empty()
            && scope_files(from_scope)
                .chain(scope_files(to_scope))
                .any(is_shader_anchor));
    if is_wgsl {
        return unchecked_message(
            "no call-fact provider",
            "WGSL render arrow not checked: no JSX fact provider".to_string(),
        );
    }

    if anchors.is_empty() {
        return unchecked(
            "unanchored",
            &format!("no anchor at {}", index.side.as_str()),
        );
    }

    let anchor_files = files_of(&anchors);
    if anchors.iter().any(|a| !is_compiler_source(&a.file)) {
        return unchecked(
            "no-provider",
            &format!("no JSX fact provider for {}", joined(&anchor_files)),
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
    let mut overlapping: Vec<&EngineRelation> = Vec::new();
    for anchor in &anchors {
        overlapping.extend(
            typescript_overlapping(&index.render_relations_by_file, anchor)
                .filter(|r| from_scope.is_none_or(|scope| entity_owned_by_scope(&r.from, scope))),
        );
    }

    finish_render_check(
        &overlapping,
        &anchors,
        to_box_id,
        index,
        scopes,
        &relevant_files,
        &anchor_files,
    )
}

fn finish_render_check(
    overlapping: &[&EngineRelation],
    anchors: &[&ResolvedAnchor],
    to_box_id: &str,
    index: &CallSideIndex<'_>,
    scopes: &BoxScopeResult,
    relevant_files: &IndexSet<&str>,
    anchor_files: &IndexSet<&str>,
) -> ArrowCallCheckResult {
    let matched = overlapping
        .iter()
        .filter(|r| compiler_targets(r, to_box_id, index, scopes))
        .count();
    if matched > 0 {
        let level = ArrowProofLevel::VerifiedTs;
        let noun = if matched == 1 { "render" } else { "renders" };
        let detail = format!("{}: {matched} {noun} of {to_box_id}", label(level));
        return passed(level, detail, matched);
    }

    if overlapping.is_empty() {
        return no_match_fault(format!(
            "no JSX component sites at anchored lines ({})",
            places(anchors)
        ));
    }

    let unresolved_render = overlapping.iter().any(|r| {
        !r.resolved || has_indirect_callback_reference(r, to_box_id, index, scopes, Some(r))
    });
    if !unresolved_render
        && overlapping
            .iter()
            .all(|r| is_concrete_callable_outside_to_box(r, index))
    {
        return no_match_fault(format!(
            "anchored JSX render(s) resolve to concrete targets outside {to_box_id}"
        ));
    }

    if let Some(hit) = check_provider_limits(relevant_files, anchor_files, COMPILER_PROVIDER, index)
    {
        return unchecked_limit(&hit);
    }

    let unresolved_limit = file_unresolved_limit(anchor_files, index);
    if unresolved_render {
        return unchecked(
            "unresolved",
            "unresolved render or indirect callback reference",
        );
    }
    if let Some(limit) = unresolved_limit {
        return unchecked("unresolved", &limit.detail);
    }

    unchecked(
        "dispatch",
        &format!("render targets non-concrete or dynamic dispatch outside {to_box_id}"),
    )
}
