//! Port of `src/report/ts-assignability.ts`. The checks themselves are in `assignability.rs`.

use crate::assignability::check_ts_assignability_with_session;
pub use crate::assignability::{TsAssignabilityCheck, TsAssignabilityOutcome, TsTypeTarget};
use crate::ts_scope::{NoCompiler, ReportQuery};

// @topic ts-compiler-adapter
pub fn check_scoped_pairs(
    query: &ReportQuery<'_>,
    checks: &[TsAssignabilityCheck],
) -> Vec<TsAssignabilityOutcome> {
    if checks.is_empty() {
        return Vec::new();
    }
    let not_checked = |reason: NoCompiler, detail: &str| {
        checks
            .iter()
            .map(|check| TsAssignabilityOutcome::NotChecked {
                key: check.key.clone(),
                reason: reason.as_str().to_string(),
                detail: detail.to_string(),
            })
            .collect()
    };
    match query {
        ReportQuery::NotChecked { reason, detail } => not_checked(*reason, detail),
        ReportQuery::Session(session) => {
            let mut outcomes = Vec::new();
            match session.with_session(&mut |session| {
                outcomes = check_ts_assignability_with_session(session, checks);
            }) {
                Ok(()) => outcomes,
                Err(message) => not_checked(
                    NoCompiler::CompilerUnavailable,
                    &format!("TypeScript compiler unavailable: {message}"),
                ),
            }
        }
    }
}
