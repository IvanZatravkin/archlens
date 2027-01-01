//! Reports: reading a report file, checking what it claims against a review and resolving it into
//! the model that is rendered as pages, text and pictures, with the type comparisons those checks need.
//! Zero filesystem I/O, zero subprocesses, zero `tsrs_*` dependencies.
//! @feature checked-change-reports

mod anchor_select;
mod anchor_visit;
pub mod assignability;
pub mod call_check;
mod channel_check;
pub mod check;
mod check_host;
mod checker;
mod contract_proof;
mod engine_access;
pub mod engine_anchor;
pub mod engine_symbol;
pub mod facts;
mod gpu_flow;
pub mod hunks;
pub mod port_check;
mod port_types;
pub mod render_text;
mod resolution;
pub mod resolve;
mod section;
pub mod sections;
mod text_fields;
mod ts_assignability;
mod ts_receipt;
pub mod ts_scope;
mod ts_type_walk;
mod wgsl_compose;

pub use assignability::{
    TsAssignabilityCheck, TsAssignabilityOutcome, TsReturnReceiptOutcome, TsReturnReceiptTarget,
    TsTypeTarget, check_ts_assignability_with_session, check_ts_return_receipts_with_session,
    run_scoped_ts_assignability, run_scoped_ts_return_receipts,
};
