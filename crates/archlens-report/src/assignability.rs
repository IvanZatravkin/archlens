mod assignment;
mod receipts;
mod scoped;

#[cfg(test)]
mod tests;

pub use assignment::{
    TsAssignabilityCheck, TsAssignabilityOutcome, TsReturnReceiptOutcome, TsReturnReceiptTarget,
    TsTypeTarget, check_ts_assignability_with_session,
};
pub use receipts::check_ts_return_receipts_with_session;
pub use scoped::{run_scoped_ts_assignability, run_scoped_ts_return_receipts};
