use super::footer::footer_note;
use super::format::format_compare_spec;
use super::picture::{gap_summary, missing_value, render_bar_picture_text, row_text_line};
use crate::query_limits::format_bar_limits;
use crate::text_ledger::{Panels, Verifier, Writer};
use archlens_report_model::sections::Bars as Model;

pub(in crate::sections) fn text(picture: &Model, w: &mut Writer, _: &Panels<'_>) {
    w.raw("");
    for line in render_bar_picture_text(picture).lines() {
        w.emit("barPicture", line.to_string());
    }
}

pub(in crate::sections) fn ledger(picture: &Model, check: &mut Verifier<'_>, _: &Panels<'_>) {
    let mut needles = vec![
        picture.title.as_deref().unwrap_or("Query bars").to_string(),
        format!("Query: {}", picture.query),
        format!("Value: {} ({})", picture.value, picture.unit),
    ];
    if let Some(lead) = picture.lead.as_deref() {
        needles.push(lead.to_string());
    }
    if let Some(compare) = picture.compare.as_ref() {
        needles.push(format!("Compare: {}", format_compare_spec(compare)));
    }
    if picture.rows.is_empty() {
        needles.push("No measured rows".to_string());
    }
    needles.extend(picture.rows.iter().map(|row| row_text_line(picture, row)));
    if !picture.not_measured.is_empty() {
        needles.push(missing_value(picture));
    }
    needles.extend(
        picture
            .not_measured
            .iter()
            .map(|label| format!("{label}\tnot measured")),
    );
    needles.extend(
        picture
            .gaps
            .iter()
            .map(|(family, count)| gap_summary(family, *count)),
    );
    if let Some(note) = footer_note(picture) {
        needles.push(note);
    }
    needles.extend(format_bar_limits(picture));
    check.lines("barPicture", "barPicture", &needles);
}
