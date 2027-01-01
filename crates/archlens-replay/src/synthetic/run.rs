use archlens_core::{Analysis, ExecutionSnapshot, FlowSnapshot};
use archlens_tsrs::TsSession;
use archlens_types::EngineSnapshot;

use super::changes::build_change_flows;
use super::document::build_document;
use super::fixtures::{ReplayFixtures, SyntheticReportOutput};
use super::ports::build_ports;
use super::wire::build_wire;

pub fn run_synthetic_report_proof(
    snapshot: &EngineSnapshot,
    analysis: &Analysis,
    execution: Option<&ExecutionSnapshot>,
    decision: Option<&FlowSnapshot>,
    session: Option<&mut TsSession<'_>>,
    fixtures: &ReplayFixtures,
) -> SyntheticReportOutput {
    let document = build_document(snapshot, session, fixtures);
    let (port_state, mut findings) = build_ports(
        snapshot,
        analysis,
        document.calls(),
        document.targets(),
        document.callable(),
        document.callee(),
    );
    let (proofs, wire_findings) = build_wire(
        analysis,
        execution,
        document.calls(),
        document.results(),
        &port_state,
    );
    findings.extend(wire_findings);
    let (types, ports) = port_state.into_types_and_ports();
    let change_flows = build_change_flows(analysis, execution, decision);
    let (doc, pairs, results, calls, receipts) = document.into_parts();

    SyntheticReportOutput {
        fixture: "synthetic-over-capture".to_string(),
        doc,
        pairs,
        results,
        calls,
        receipts,
        proofs,
        types,
        ports,
        findings,
        change_flows,
    }
}
