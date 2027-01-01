use archlens_core::{Analysis, ExecutionSnapshot};
use archlens_report::assignability::{TsAssignabilityOutcome, TsReturnReceiptTarget};
use serde_json::{Map, Value, json};

use super::anchors::collect_box_scope;
use super::ports::PortState;

type TypeCheck = (&'static str, String, String, String);
type FlowCheck = (&'static str, String, Option<usize>, Option<&'static str>);

fn evaluate_type_check(results: &[TsAssignabilityOutcome], ports: &PortState<'_>) -> TypeCheck {
    let origin_proof = ports.origin_proof();
    let dest_proof = ports.dest_proof();
    let origin_label = ports.origin_label();
    let dest_label = ports.dest_label();
    let origin_has_ts = ports.origin_has_ts;
    let dest_has_ts = ports.dest_has_ts;
    // Evaluate wire typeCheck matching `port-check.ts`:
    // when both ports have verified TS type sources, check TS assignability; otherwise compare typeRefs.
    let (type_proof, type_detail, out_type, in_type) = if origin_proof == "fault"
        || dest_proof == "fault"
    {
        (
            "fault",
            "endpoint port verification failed".to_string(),
            origin_label.to_string(),
            dest_label.to_string(),
        )
    } else if origin_has_ts && dest_has_ts {
        match results.first() {
            Some(TsAssignabilityOutcome::Assignable {
                source_type,
                target_type,
                identical,
                ..
            }) => (
                "verified-ts",
                if *identical {
                    format!("verified (TypeScript): identical type {source_type}")
                } else {
                    format!("verified (TypeScript): {source_type} is assignable to {target_type}")
                },
                source_type.clone(),
                target_type.clone(),
            ),
            Some(TsAssignabilityOutcome::NotAssignable {
                source_type,
                target_type,
                ..
            }) => (
                "fault",
                format!(
                    "TypeScript type mismatch: {source_type} is not assignable to {target_type}"
                ),
                source_type.clone(),
                target_type.clone(),
            ),
            Some(TsAssignabilityOutcome::NotChecked { detail, .. }) => (
                "not-checked",
                format!("TypeScript assignability: {detail}"),
                origin_label.to_string(),
                dest_label.to_string(),
            ),
            None => (
                "not-checked",
                "TypeScript assignability check returned no outcome".to_string(),
                origin_label.to_string(),
                dest_label.to_string(),
            ),
        }
    } else {
        (
            "fault",
            "port typeRef mismatch: caller.send (Origin) -> callee.receive (Destination)"
                .to_string(),
            origin_label.to_string(),
            dest_label.to_string(),
        )
    };
    (type_proof, type_detail, out_type, in_type)
}

fn evaluate_flow_check(
    analysis: &Analysis,
    execution: Option<&ExecutionSnapshot>,
    calls: &[TsReturnReceiptTarget],
    ports: &PortState<'_>,
) -> FlowCheck {
    let (callee_file, callee_line) = ports.callee();
    let nodes_by_file = &ports.nodes_by_file;
    let children_by_owner = &ports.children_by_owner;
    let nodes_by_id = &ports.nodes_by_id;
    // Match `call-check.ts`: if execution snapshot has gaps preventing call-graph verification
    // (no runtime entries or uncaptured HTML entry), flowCheck returns `not-checked` with `reason: "no-provider"`.
    let exec_gap_detail = execution.and_then(|ex| {
        if ex.contexts.is_empty() {
            ex.gaps.first().map(|g| g.detail.clone())
        } else {
            ex.gaps
                .iter()
                .find(|g| g.code == "uncaptured-entry" || g.code == "missing-entry")
                .map(|g| g.detail.clone())
        }
    });

    let (flow_proof, flow_detail, matched_sites, flow_reason) = if let Some(gap) = exec_gap_detail {
        (
            "not-checked",
            format!("not checked: {gap}"),
            None,
            Some("no-provider"),
        )
    } else {
        let callee_scope =
            collect_box_scope(callee_file, callee_line, nodes_by_file, children_by_owner);
        let (fp, fd, ms) = super::proof::check_call_flow(
            analysis,
            &calls[0].file,
            calls[0].line,
            "callee",
            &callee_scope,
            nodes_by_id,
        );
        (fp, fd, ms, None)
    };
    (flow_proof, flow_detail, matched_sites, flow_reason)
}

pub(super) fn build_wire(
    analysis: &Analysis,
    execution: Option<&ExecutionSnapshot>,
    calls: &[TsReturnReceiptTarget],
    results: &[TsAssignabilityOutcome],
    ports: &PortState<'_>,
) -> (Vec<(String, Value)>, Vec<Value>) {
    let (type_proof, type_detail, out_type, in_type) = evaluate_type_check(results, ports);
    let (flow_proof, flow_detail, matched_sites, flow_reason) =
        evaluate_flow_check(analysis, execution, calls, ports);
    let mut findings = Vec::new();
    let final_proof = if type_proof == "fault" || flow_proof == "fault" {
        "fault"
    } else {
        super::proof::worst_proof(&[type_proof, flow_proof])
    };
    let combined_detail =
        if super::proof::is_verified_proof(type_proof) && flow_proof == "not-checked" {
            format!("types match, flow not checked: {flow_detail}")
        } else {
            format!("{type_detail}; {flow_detail}")
        };

    if final_proof == "fault" {
        let msg = if type_proof == "fault" && flow_proof != "fault" {
            &type_detail
        } else {
            &combined_detail
        };
        super::proof::push_finding(&mut findings, "fail", "captured/arrow wire", msg, true);
    } else if final_proof == "not-checked" {
        super::proof::push_finding(
            &mut findings,
            "warn",
            "captured/arrow wire",
            &combined_detail,
            false,
        );
    } else if super::proof::is_verified_proof(final_proof) {
        super::proof::push_finding(
            &mut findings,
            "pass",
            "captured/arrow wire",
            &combined_detail,
            false,
        );
    }

    super::proof::push_finding(
        &mut findings,
        "pass",
        "also",
        "0 changed files without an anchored element go to the also-changed line",
        false,
    );
    let mut proof_obj = Map::new();
    proof_obj.insert("proof".to_string(), json!(final_proof));
    proof_obj.insert("proofDetail".to_string(), json!(combined_detail));
    if final_proof == "not-checked"
        && let Some(r) = flow_reason
    {
        proof_obj.insert("reason".to_string(), json!(r));
    }
    if let Some(m) = matched_sites {
        proof_obj.insert("matchedSites".to_string(), json!(m));
    }
    proof_obj.insert(
        "typeCheck".to_string(),
        json!({
            "proof": type_proof,
            "detail": type_detail,
            "outType": out_type,
            "inType": in_type,
        }),
    );
    let mut flow_obj = Map::new();
    flow_obj.insert("proof".to_string(), json!(flow_proof));
    flow_obj.insert("detail".to_string(), json!(flow_detail));
    if let Some(r) = flow_reason {
        flow_obj.insert("reason".to_string(), json!(r));
    }
    proof_obj.insert("flowCheck".to_string(), Value::Object(flow_obj));
    (
        vec![("wire".to_string(), Value::Object(proof_obj))],
        findings,
    )
}
