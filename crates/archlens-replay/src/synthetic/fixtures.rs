use archlens_report::assignability::{
    TsAssignabilityCheck, TsAssignabilityOutcome, TsReturnReceiptOutcome, TsReturnReceiptTarget,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptFixture {
    pub file: String,
    pub line: u32,
    pub needle: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalleeFixture {
    pub file: String,
    pub line: u32,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateFixture {
    pub file: String,
    pub start: u32,
    pub end: u32,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInvariants {
    pub target_file: String,
    pub target_line: u32,
    pub caller_file: String,
    pub caller_line: u32,
    pub caller_operand: String,
    pub specifier: String,
    pub export_decl_name: String,
    pub export_signature_member: String,
    pub dynamic_call_line: u32,
    pub dynamic_call_operand: String,
    pub candidates: Vec<CandidateFixture>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayFixtures {
    #[serde(default)]
    pub receipt_calls: Vec<ReceiptFixture>,
    pub callee: Option<CalleeFixture>,
    pub invariants: Option<WorkspaceInvariants>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignatureArity {
    pub min: usize,
    /// `None` represents unbounded (`Infinity`, e.g., rest parameters).
    pub max: Option<usize>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyntheticReportOutput {
    pub fixture: String,
    pub doc: Value,
    pub pairs: Vec<TsAssignabilityCheck>,
    pub results: Vec<TsAssignabilityOutcome>,
    pub calls: Vec<TsReturnReceiptTarget>,
    pub receipts: Vec<TsReturnReceiptOutcome>,
    pub proofs: Vec<(String, Value)>,
    pub types: Vec<Value>,
    pub ports: Vec<(String, Value)>,
    pub findings: Vec<Value>,
    pub change_flows: Value,
}
