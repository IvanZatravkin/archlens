use archlens_types::languages::{
    COMPILER_PROVIDER, Collector, is_compiler_source, native_anchor_collector,
};
use archlens_types::ts_types::EngineRelation;
use indexmap::{IndexMap, IndexSet};

use crate::ts_receipt::{TsReturnReceiptChecker, TsReturnReceiptOutcome, TsReturnReceiptTarget};
use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::records::{ArrowProofLevel, ResolvedAnchor};

use super::compiler::{
    ambiguous_scope, compiler_targets, kind_text, overlapping_scope, plural, scope_files,
    side_anchors, typescript_overlapping,
};
use super::index::CallSideIndex;
use super::limits::{
    check_anchor_file_integrity, check_provider_limits, file_unresolved_limit, unchecked_limit,
};
use super::render::is_shader_anchor;
use super::scope::{BoxScope, BoxScopeResult, lies_in_scope, location_owned_by_scope};
use super::syntax::{files_of, joined};
use super::targets::{has_indirect_callback_reference, is_concrete_callable_outside_to_box};
use super::verdict::{
    ArrowCallCheckResult, label, no_match_fault, passed, unchecked, unchecked_message,
};

/// Identity of a call or construct relation (`relationKey`).
fn relation_key(relation: &EngineRelation) -> String {
    let target = relation
        .to
        .as_deref()
        .or(relation.to_text.as_deref())
        .unwrap_or_default();
    let at = &relation.location;
    format!(
        "{}:{}>{target}@{}:{}:{}",
        relation.kind, relation.from, at.file, at.line, at.column
    )
}

// @topic report-claim-checking
/// Verify a data `return` arrow (`from_box_id` callee -> `to_box_id` caller).
/// Never verifies a return as a forward call, nor without independent TypeScript receipt evidence.
pub fn check_picture_arrow_return(
    arrow: &RawMap,
    from_box_id: &str,
    to_box_id: &str,
    arrow_anchors: &[ResolvedAnchor],
    index: &CallSideIndex<'_>,
    scopes: &BoxScopeResult,
    check_ts_return_receipt: Option<&TsReturnReceiptChecker<'_>>,
) -> ArrowCallCheckResult {
    if arrow.get("kind").and_then(Raw::as_str) != Some("return") {
        return unchecked(
            "unbacked",
            &format!("unbacked {} arrow", kind_text(arrow, "non-return")),
        );
    }

    if overlapping_scope(from_box_id, to_box_id, scopes) {
        return ambiguous_scope(from_box_id, to_box_id);
    }
    let from_scope = scopes.boxes.get(from_box_id);
    let to_scope = scopes.boxes.get(to_box_id);

    let anchors = side_anchors(arrow_anchors, index.side);
    if anchors.is_empty() {
        return unchecked(
            "unanchored",
            &format!("no receipt anchor at {}", index.side.as_str()),
        );
    }

    let is_wgsl = anchors.iter().any(|a| is_shader_anchor(&a.file))
        || scope_files(from_scope)
            .chain(scope_files(to_scope))
            .any(is_shader_anchor);
    if is_wgsl {
        return unchecked_message(
            "no call-fact provider",
            "WGSL data return not checked: no call-fact provider".to_string(),
        );
    }

    if anchors
        .iter()
        .any(|a| native_anchor_collector(&a.file) == Some(Collector::Rust))
    {
        return unchecked(
            "unbacked",
            "Rust data return receipt cannot be statically verified",
        );
    }

    let anchor_files = files_of(&anchors);
    if !anchors.iter().any(|a| is_compiler_source(&a.file)) {
        return unchecked(
            "no-provider",
            &format!("no return-receipt provider for {}", joined(&anchor_files)),
        );
    }

    if let Some(hit) = check_anchor_file_integrity(&anchor_files, COMPILER_PROVIDER, index) {
        return unchecked_limit(&hit);
    }

    let receipt_anchors: Vec<&ResolvedAnchor> = anchors
        .iter()
        .copied()
        .filter(|a| {
            to_scope.is_some_and(|scope| {
                is_compiler_source(&a.file)
                    && location_owned_by_scope(&a.file, a.line, a.end_line, scope)
            })
        })
        .collect();
    if receipt_anchors.is_empty() {
        return unchecked(
            "no-receipt-anchor",
            &format!("no receipt anchor in {to_box_id}"),
        );
    }
    let receipt_files = files_of(&receipt_anchors);

    check_return_receipt_calls(
        ReturnTarget {
            from_box_id,
            to_box_id,
            receipt_anchors: &receipt_anchors,
            receipt_files: &receipt_files,
            from_scope,
            to_scope,
        },
        index,
        scopes,
        check_ts_return_receipt,
    )
}

struct ReturnTarget<'a> {
    from_box_id: &'a str,
    to_box_id: &'a str,
    receipt_anchors: &'a [&'a ResolvedAnchor],
    receipt_files: &'a IndexSet<&'a str>,
    from_scope: Option<&'a BoxScope>,
    to_scope: Option<&'a BoxScope>,
}

fn check_return_receipt_calls(
    target: ReturnTarget<'_>,
    index: &CallSideIndex<'_>,
    scopes: &BoxScopeResult,
    check_ts_return_receipt: Option<&TsReturnReceiptChecker<'_>>,
) -> ArrowCallCheckResult {
    let ReturnTarget {
        from_box_id,
        to_box_id,
        receipt_anchors,
        receipt_files,
        from_scope,
        to_scope,
    } = target;
    let mut overlapping: IndexMap<String, &EngineRelation> = IndexMap::new();
    for &anchor in receipt_anchors {
        for relation in typescript_overlapping(&index.call_relations_by_file, anchor) {
            if to_scope
                .is_none_or(|scope| lies_in_scope(&relation.from, &relation.location, Some(scope)))
            {
                overlapping
                    .entry(relation_key(relation))
                    .or_insert(relation);
            }
        }
    }

    let matched: Vec<&EngineRelation> = overlapping
        .values()
        .copied()
        .filter(|r| compiler_targets(r, from_box_id, index, scopes))
        .collect();
    let unresolved_call = overlapping.values().any(|r| {
        !r.resolved || has_indirect_callback_reference(r, from_box_id, index, scopes, None)
    });

    if matched.is_empty() {
        if overlapping.is_empty() {
            return unchecked(
                "no-receipt-call",
                &format!("no call to {from_box_id} at anchored {to_box_id} lines"),
            );
        }
        if unresolved_call {
            return unchecked(
                "unresolved",
                "unresolved call or indirect callback reference",
            );
        }
        if overlapping
            .values()
            .all(|r| is_concrete_callable_outside_to_box(r, index))
        {
            return no_match_fault(format!(
                "anchored call(s) resolve to concrete targets outside {from_box_id}"
            ));
        }
        let relevant_files: IndexSet<&str> = receipt_files
            .iter()
            .copied()
            .chain(scope_files(from_scope))
            .chain(scope_files(to_scope))
            .collect();
        if let Some(hit) =
            check_provider_limits(&relevant_files, receipt_files, COMPILER_PROVIDER, index)
        {
            return unchecked_limit(&hit);
        }
        if let Some(limit) = file_unresolved_limit(receipt_files, index) {
            return unchecked("unresolved", &limit.detail);
        }
        return unchecked(
            "dispatch",
            &format!("call targets non-concrete or dynamic dispatch outside {from_box_id}"),
        );
    }

    let Some(check_receipt) = check_ts_return_receipt else {
        return unchecked(
            "no-provider",
            "TypeScript return receipt checker unavailable",
        );
    };
    let targets: Vec<TsReturnReceiptTarget> = matched
        .iter()
        .map(|relation| TsReturnReceiptTarget {
            file: relation.location.file.clone(),
            line: relation.location.line,
            column: relation.location.column,
            end_line: relation.location.end_line,
            end_column: relation.location.end_column,
            kind: Some(
                if relation.kind == "constructs" {
                    "constructs"
                } else {
                    "calls"
                }
                .to_string(),
            ),
        })
        .collect();
    return_receipt_verdict(&check_receipt(&targets), from_box_id, to_box_id)
}

fn return_receipt_verdict(
    outcomes: &[TsReturnReceiptOutcome],
    from_box_id: &str,
    to_box_id: &str,
) -> ArrowCallCheckResult {
    use TsReturnReceiptOutcome::{NotChecked, NotReceived, Received, VoidReturn};

    let received = outcomes
        .iter()
        .filter(|o| matches!(o, Received { .. }))
        .count();
    if received > 0 {
        let level = ArrowProofLevel::VerifiedTs;
        let detail = format!(
            "{}: {received} received return{} from {from_box_id}",
            label(level),
            plural(received)
        );
        return passed(level, detail, received);
    }
    let void = outcomes.iter().find_map(|o| match o {
        VoidReturn { return_type, .. } => Some(return_type.as_deref()),
        _ => None,
    });
    if let Some(return_type) = void
        && outcomes.iter().all(|o| matches!(o, VoidReturn { .. }))
    {
        return no_match_fault(format!(
            "anchored call to {from_box_id} returns {}, not a data value",
            return_type
                .filter(|return_type| !return_type.is_empty())
                .unwrap_or("void")
        ));
    }
    if outcomes.iter().any(|o| matches!(o, NotReceived { .. })) {
        return unchecked(
            "not-received",
            &format!("anchored call return value is not received in {to_box_id}"),
        );
    }
    if let Some((reason, detail)) = outcomes.iter().find_map(|o| match o {
        NotChecked { reason, detail } => Some((reason, detail)),
        _ => None,
    }) {
        return unchecked(reason, detail);
    }
    unchecked("unbacked", "unbacked return arrow")
}
