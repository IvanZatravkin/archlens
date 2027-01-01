//! Port of `src/report/ts-receipt.ts`. The checks themselves are in `assignability.rs`.

use crate::assignability::check_ts_return_receipts_with_session;
pub use crate::assignability::{TsReturnReceiptOutcome, TsReturnReceiptTarget};
use crate::ts_scope::{NoCompiler, ReportQuery};

pub type TsReturnReceiptChecker<'a> =
    dyn Fn(&[TsReturnReceiptTarget]) -> Vec<TsReturnReceiptOutcome> + 'a;

// @topic ts-compiler-adapter
/// `scopedReturnChecker`.
pub fn scoped_return_checker<'a>(query: ReportQuery<'a>) -> Box<TsReturnReceiptChecker<'a>> {
    Box::new(move |targets| {
        if targets.is_empty() {
            return Vec::new();
        }
        let not_checked = |reason: NoCompiler, detail: &str| {
            targets
                .iter()
                .map(|_| TsReturnReceiptOutcome::NotChecked {
                    reason: reason.as_str().to_string(),
                    detail: detail.to_string(),
                })
                .collect()
        };
        match &query {
            ReportQuery::NotChecked { reason, detail } => not_checked(*reason, detail),
            ReportQuery::Session(session) => {
                let mut outcomes = Vec::new();
                match session.with_session(&mut |session| {
                    outcomes = check_ts_return_receipts_with_session(session, targets);
                }) {
                    Ok(()) => outcomes,
                    Err(message) => not_checked(
                        NoCompiler::CompilerUnavailable,
                        &format!("TypeScript compiler unavailable: {message}"),
                    ),
                }
            }
        }
    })
}
