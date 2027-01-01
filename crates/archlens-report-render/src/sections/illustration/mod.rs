mod html;
mod text;

pub(in crate::sections) use html::html;
pub(in crate::sections) use text::{ledger, text};

pub(in crate::sections) fn has_pictures(
    value: &archlens_report_model::sections::Illustration,
) -> bool {
    let mut frames = value.content.rows.iter().flat_map(|row| &row.frames);
    frames.any(|frame| frame.png.is_some())
}

pub(in crate::sections) fn proofs(
    value: &archlens_report_model::sections::Illustration,
    summary: &mut archlens_report_model::model::ReportProofSummary,
) {
    summary.authored_labels_present |= !value.content.credit.is_empty();
}
