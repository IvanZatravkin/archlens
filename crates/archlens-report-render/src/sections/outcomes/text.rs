use crate::text_ledger::{Panels, Verifier, Writer, not_matched, prefixed};
use archlens_report_model::js_raw::truthy;
use archlens_report_model::sections::Outcomes as Model;
use archlens_report_model::sections::{OutcomeChangeKind, OutcomeSideState, ReportOutcomeCell};

fn tsv_cell(text: &str) -> String {
    let mut out = String::new();
    let mut in_break = false;
    for c in text.chars() {
        if matches!(c, '\t' | '\r' | '\n') {
            if !in_break {
                out.push(' ');
            }
            in_break = true;
        } else {
            out.push(c);
            in_break = false;
        }
    }
    archlens_core::js::js_trim(&out).to_string()
}

fn format_outcome_text_cell(cell: &ReportOutcomeCell) -> String {
    let detail = truthy(&cell.detail).map_or_else(String::new, |d| format!(" ({d})"));
    match cell.state {
        OutcomeSideState::Pass => format!("✓ pass{detail}"),
        OutcomeSideState::Fail => format!("✕ fail{detail}"),
        OutcomeSideState::NotMeasured => {
            let note = cell.missing_reason.as_ref().or(cell.detail.as_ref());
            match note.filter(|n| !n.is_empty()) {
                Some(note) => format!("! not measured ({note})"),
                None => "! not measured".to_string(),
            }
        }
    }
}

fn format_outcome_text_source(cell: &ReportOutcomeCell) -> String {
    format!(
        "{} ({}{})",
        cell.source_path.as_deref().unwrap_or("none"),
        cell.revision_status.as_str(),
        not_matched(cell.revision_status)
    )
}

pub(in crate::sections) fn text(outcomes: &Model, w: &mut Writer, _: &Panels<'_>) {
    w.raw("");
    w.emit("outcomes", format!("outcomes \"{}\"", outcomes.title));
    if let Some(caption) = &outcomes.caption {
        w.emit("outcomes", format!("  authored: {caption}"));
    }
    for m in &outcomes.missing_inputs {
        let side = match m.side {
            archlens_core::FlowSide::Base => "before",
            archlens_core::FlowSide::Head => "after",
        };
        w.emit(
            "outcomes",
            format!(
                "  ! {side} {} source={} ({})",
                m.kind.as_str(),
                m.source_path.as_deref().unwrap_or("none"),
                m.reason
            ),
        );
    }
    w.emit(
        "outcomes",
        "Check\tBefore\tAfter\tChange\tSource".to_string(),
    );
    for row in &outcomes.rows {
        let change = match row.change {
            OutcomeChangeKind::NotMeasured => "not measured",
            other => other.as_str(),
        };
        let source = format!(
            "before: {}; after: {}",
            format_outcome_text_source(&row.before),
            format_outcome_text_source(&row.after)
        );
        let cells = [
            row.label.clone(),
            format_outcome_text_cell(&row.before),
            format_outcome_text_cell(&row.after),
            change.to_string(),
            source,
        ];
        let cells: Vec<String> = cells.iter().map(|c| tsv_cell(c)).collect();
        w.emit("outcomes", cells.join("\t"));
    }
}

pub(in crate::sections) fn ledger(outcomes: &Model, check: &mut Verifier<'_>, _: &Panels<'_>) {
    check.lines(
        "outcomes",
        "outcomes",
        &[
            format!("outcomes \"{}\"", outcomes.title),
            prefixed("authored: ", &outcomes.caption),
        ],
    );
}
