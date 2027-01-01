//! Port of `src/report/text.ts`.

mod format;
mod ports;
mod render;
mod verify;

#[cfg(test)]
mod tests;

pub use crate::text_ledger::{LedgerQuote, ReportTextLedger};
pub use format::{format_strict_arrow_summary, render_findings_text};
pub use render::{ReportText, render_report_text, render_report_text_with_ledger};
pub use verify::verify_emitted_report_ledger;
