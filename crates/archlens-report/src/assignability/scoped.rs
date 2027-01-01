use archlens_lang_ts::to_ts_program_input;
use archlens_tsrs::TsProgram;
use archlens_types::snapshot::EngineSnapshot;

use crate::ts_scope::checked_tsconfig;

use super::assignment::{
    TsAssignabilityCheck, TsAssignabilityOutcome, TsReturnReceiptOutcome, TsReturnReceiptTarget,
    check_ts_assignability_with_session,
};
use super::receipts::check_ts_return_receipts_with_session;

// @topic ts-compiler-adapter
pub fn run_scoped_ts_assignability(
    snapshot: &EngineSnapshot,
    side: &str,
    tsconfig_override: Option<&str>,
    checks: &[TsAssignabilityCheck],
) -> Vec<TsAssignabilityOutcome> {
    if checks.is_empty() {
        return Vec::new();
    }
    let (resolved_opt, captured) = match checked_tsconfig(snapshot, tsconfig_override) {
        Ok(found) => found,
        Err(detail) => {
            return checks
                .iter()
                .map(|c| TsAssignabilityOutcome::NotChecked {
                    key: c.key.clone(),
                    reason: "compiler-unavailable".to_string(),
                    detail: detail.clone(),
                })
                .collect();
        }
    };
    let tsconfig = resolved_opt.unwrap_or_else(|| "tsconfig.json".to_string());
    if !captured {
        let detail = format!("{tsconfig} was not captured at {side}");
        return checks
            .iter()
            .map(|c| TsAssignabilityOutcome::NotChecked {
                key: c.key.clone(),
                reason: "no-tsconfig".to_string(),
                detail: detail.clone(),
            })
            .collect();
    }
    let mut input = to_ts_program_input(snapshot, Some(tsconfig), true);
    input.require_valid_config = true;
    match TsProgram::open(&input) {
        Ok(program) => {
            program.with_session(|session| check_ts_assignability_with_session(session, checks))
        }
        Err(err) => {
            let detail = format!("TypeScript compiler unavailable: {err}");
            checks
                .iter()
                .map(|c| TsAssignabilityOutcome::NotChecked {
                    key: c.key.clone(),
                    reason: "compiler-unavailable".to_string(),
                    detail: detail.clone(),
                })
                .collect()
        }
    }
}

// @topic ts-compiler-adapter
pub fn run_scoped_ts_return_receipts(
    snapshot: &EngineSnapshot,
    side: &str,
    tsconfig_override: Option<&str>,
    targets: &[TsReturnReceiptTarget],
) -> Vec<TsReturnReceiptOutcome> {
    if targets.is_empty() {
        return Vec::new();
    }
    let (resolved_opt, captured) = match checked_tsconfig(snapshot, tsconfig_override) {
        Ok(found) => found,
        Err(detail) => {
            return targets
                .iter()
                .map(|_| TsReturnReceiptOutcome::NotChecked {
                    reason: "compiler-unavailable".to_string(),
                    detail: detail.clone(),
                })
                .collect();
        }
    };
    let tsconfig = resolved_opt.unwrap_or_else(|| "tsconfig.json".to_string());
    if !captured {
        let detail = format!("{tsconfig} was not captured at {side}");
        return targets
            .iter()
            .map(|_| TsReturnReceiptOutcome::NotChecked {
                reason: "no-tsconfig".to_string(),
                detail: detail.clone(),
            })
            .collect();
    }
    let mut input = to_ts_program_input(snapshot, Some(tsconfig), true);
    input.require_valid_config = true;
    match TsProgram::open(&input) {
        Ok(program) => {
            program.with_session(|session| check_ts_return_receipts_with_session(session, targets))
        }
        Err(err) => {
            let detail = format!("TypeScript compiler unavailable: {err}");
            targets
                .iter()
                .map(|_| TsReturnReceiptOutcome::NotChecked {
                    reason: "compiler-unavailable".to_string(),
                    detail: detail.clone(),
                })
                .collect()
        }
    }
}
