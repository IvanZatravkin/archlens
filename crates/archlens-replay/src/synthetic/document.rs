use archlens_engine::resolve_snapshot_tsconfig;
use archlens_report::assignability::{
    TsAssignabilityCheck, TsAssignabilityOutcome, TsReturnReceiptOutcome, TsReturnReceiptTarget,
    TsTypeTarget, check_ts_assignability_with_session, check_ts_return_receipts_with_session,
    run_scoped_ts_assignability, run_scoped_ts_return_receipts,
};
use archlens_tsrs::TsSession;
use archlens_types::{Config, EngineSnapshot};
use serde_json::{Value, json};

use super::anchors::CallableAnchor;
use super::fixtures::ReplayFixtures;

pub(super) struct DocumentState {
    targets: Vec<TsTypeTarget>,
    calls: Vec<TsReturnReceiptTarget>,
    callable: CallableAnchor,
    pairs: Vec<TsAssignabilityCheck>,
    results: Vec<TsAssignabilityOutcome>,
    receipts: Vec<TsReturnReceiptOutcome>,
    doc: Value,
    callee_file: String,
    callee_line: u32,
}

impl DocumentState {
    pub(super) fn targets(&self) -> &[TsTypeTarget] {
        &self.targets
    }

    pub(super) fn calls(&self) -> &[TsReturnReceiptTarget] {
        &self.calls
    }

    pub(super) fn callable(&self) -> &CallableAnchor {
        &self.callable
    }

    pub(super) fn results(&self) -> &[TsAssignabilityOutcome] {
        &self.results
    }

    pub(super) fn callee(&self) -> (&str, u32) {
        (&self.callee_file, self.callee_line)
    }

    pub(super) fn into_parts(
        self,
    ) -> (
        Value,
        Vec<TsAssignabilityCheck>,
        Vec<TsAssignabilityOutcome>,
        Vec<TsReturnReceiptTarget>,
        Vec<TsReturnReceiptOutcome>,
    ) {
        (
            self.doc,
            self.pairs,
            self.results,
            self.calls,
            self.receipts,
        )
    }
}

fn evaluate_scoped_checks(
    snapshot: &EngineSnapshot,
    session: Option<&mut TsSession<'_>>,
    pairs: &[TsAssignabilityCheck],
    calls: &[TsReturnReceiptTarget],
) -> (Vec<TsAssignabilityOutcome>, Vec<TsReturnReceiptOutcome>) {
    // Match `ts-assignability.ts` / `ts-receipt.ts`: when no tsconfig is captured at head,
    // scoped checks return `not-checked` (`no-tsconfig`) even if a review session is open.
    let (resolved_tsconfig, has_tsconfig) = resolve_snapshot_tsconfig(snapshot, &Config::default());
    if !has_tsconfig {
        let cfg_name = resolved_tsconfig.unwrap_or_else(|| "tsconfig.json".to_string());
        let detail = format!("{cfg_name} was not captured at head");
        let res = pairs
            .iter()
            .map(|p| TsAssignabilityOutcome::NotChecked {
                key: p.key.clone(),
                reason: "no-tsconfig".to_string(),
                detail: detail.clone(),
            })
            .collect();
        let rec = calls
            .iter()
            .map(|_| TsReturnReceiptOutcome::NotChecked {
                reason: "no-tsconfig".to_string(),
                detail: detail.clone(),
            })
            .collect();
        return (res, rec);
    }
    match session {
        Some(sess) => (
            check_ts_assignability_with_session(sess, pairs),
            check_ts_return_receipts_with_session(sess, calls),
        ),
        None => (
            run_scoped_ts_assignability(snapshot, "head", None, pairs),
            run_scoped_ts_return_receipts(snapshot, "head", None, calls),
        ),
    }
}

pub(super) fn build_document(
    snapshot: &EngineSnapshot,
    session: Option<&mut TsSession<'_>>,
    fixtures: &ReplayFixtures,
) -> DocumentState {
    let (targets, calls, callable) =
        super::anchors::select_anchors(snapshot, &fixtures.receipt_calls);
    let a = &targets[0];
    let b = &targets[1];
    let pairs = vec![
        TsAssignabilityCheck {
            key: "forward".to_string(),
            source: a.clone(),
            target: b.clone(),
        },
        TsAssignabilityCheck {
            key: "reverse".to_string(),
            source: b.clone(),
            target: a.clone(),
        },
    ];
    let (results, receipts) = evaluate_scoped_checks(snapshot, session, &pairs, &calls);

    let caller_anchor = super::proof::make_anchor_json(&calls[0].file, calls[0].line);
    let (callee_file, callee_line) = if let Some(callee) = &fixtures.callee {
        (callee.file.clone(), callee.line)
    } else {
        (calls[1].file.clone(), calls[1].line)
    };
    let callee_anchor = super::proof::make_anchor_json(&callee_file, callee_line);
    let origin_anchor = super::proof::make_anchor_json(&a.file, a.line);
    let dest_anchor = super::proof::make_anchor_json(&b.file, b.line);
    let callable_anchor = super::proof::make_anchor_json(callable.file(), callable.line());

    let doc = json!({
        "format": "archlens-report/1",
        "revision": snapshot.revision,
        "title": "Captured span fixture",
        "lanes": [{ "id": "ts", "label": "TypeScript", "anchor": caller_anchor }],
        "types": {
            "Origin": { "label": a.name, "kind": "ts", "anchor": origin_anchor },
            "Destination": { "label": b.name, "kind": "ts", "anchor": dest_anchor },
            "WarningControl": {
                "label": a.name,
                "kind": "ts",
                "anchor": origin_anchor,
                "definition": "never & { mismatch: true }",
            },
            "ArityControl": {
                "label": callable.name(),
                "kind": "ts",
                "anchor": callable_anchor,
                "definition": "() => void",
            },
        },
        "pictures": [{
            "id": "captured",
            "side": "head",
            "boxes": [
                {
                    "id": "caller",
                    "title": "Caller",
                    "anchors": [caller_anchor],
                    "lane": "ts",
                    "row": 0,
                    "outputs": [{ "id": "send", "name": "Sent", "typeRef": "Origin" }],
                },
                {
                    "id": "callee",
                    "title": "Callee",
                    "anchors": [callee_anchor],
                    "lane": "ts",
                    "row": 1,
                    "inputs": [{ "id": "receive", "name": "Received", "typeRef": "Destination" }],
                },
            ],
            "arrows": [{
                "id": "wire",
                "kind": "call",
                "from": "caller.send",
                "to": "callee.receive",
                "anchors": [caller_anchor],
            }],
        }],
    });
    DocumentState {
        targets,
        calls,
        callable,
        pairs,
        results,
        receipts,
        doc,
        callee_file,
        callee_line,
    }
}
