use crate::elk::ElkLayout;
use crate::html_values::{caution_unless_matched, or_empty};
use archlens_drawing::escape_xml as esc;
use archlens_report_model::doc::ReportFileError;
use archlens_report_model::js_raw::truthy;
use archlens_report_model::records::{FlowSide, InputRevisionStatus};
use archlens_report_model::sections::Outcomes as Model;
use archlens_report_model::sections::{
    OutcomeChangeKind, OutcomeSideState, ReportOutcomeCell, ReportOutcomes,
};

pub(in crate::sections) fn html(
    outcomes: &Model,
    _: &mut ElkLayout,
) -> Result<String, ReportFileError> {
    Ok(render_outcomes_section(outcomes))
}

fn render_outcome_cell(cell: &ReportOutcomeCell, is_regression_after: bool) -> String {
    let not_measured = cell.state == OutcomeSideState::NotMeasured;
    let label = match cell.state {
        OutcomeSideState::Pass => "✓ pass",
        OutcomeSideState::Fail => "✕ fail",
        OutcomeSideState::NotMeasured => "! not measured",
    };
    let cls = if not_measured {
        "caution"
    } else if is_regression_after {
        "fault"
    } else {
        "ink"
    };
    let sub = match &cell.missing_reason {
        Some(_) if not_measured => &cell.missing_reason,
        _ => &cell.detail,
    };
    let sub =
        or_empty(truthy(sub).map(|s| format!(r#"<span class="outcome-sub">{}</span>"#, esc(s))));
    format!(r#"<span class="outcome-state {cls}">{label}</span>{sub}"#)
}

fn render_outcome_source_side(side: &str, cell: &ReportOutcomeCell) -> String {
    let detail = truthy(&cell.revision_detail)
        .filter(|_| cell.revision_status == InputRevisionStatus::Mismatch);
    let detail = or_empty(detail.map(|d| format!(" · {}", esc(d))));
    format!(
        r#"<span class="outcome-src">{side}: <span class="mono">{}</span> ({}{}{detail})</span>"#,
        esc(cell.source_path.as_deref().unwrap_or("none")),
        caution_unless_matched(cell.revision_status),
        esc(cell.revision_status.as_str())
    )
}

fn render_outcomes_section(outcomes: &ReportOutcomes) -> String {
    let caption = or_empty(
        outcomes
            .caption
            .as_ref()
            .map(|c| format!(r#"<p class="hint">{}</p>"#, esc(c))),
    );
    let missing: String = outcomes
        .missing_inputs
        .iter()
        .map(|m| {
            let side = match m.side {
                FlowSide::Base => "before",
                FlowSide::Head => "after",
            };
            let source = or_empty(
                truthy(&m.source_path).map(|p| format!(r#" <span class="mono">{}</span>"#, esc(p))),
            );
            format!(
                r#"<li><span class="caution">!</span> {side} ({}){source}: {}</li>"#,
                esc(m.kind.as_str()),
                esc(&m.reason)
            )
        })
        .collect();
    let missing = if missing.is_empty() {
        missing
    } else {
        format!(r#"<ul class="outcome-missing">{missing}</ul>"#)
    };
    let rows: String = outcomes
        .rows
        .iter()
        .map(|row| {
            let (change_class, change_label) = match row.change {
                OutcomeChangeKind::Regressed => ("fault", row.change.as_str()),
                OutcomeChangeKind::NotMeasured => ("caution", "not measured"),
                _ => ("ink", row.change.as_str()),
            };
            format!(
                r#"<tr class="outcome-row {}"><td>{}<span class="outcome-sub">{}</span></td><td>{}</td><td>{}</td><td><span class="outcome-change {change_class}">{change_label}</span></td><td>{}{}</td></tr>"#,
                row.change.as_str(),
                esc(&row.label),
                esc(row.kind.as_str()),
                render_outcome_cell(&row.before, false),
                render_outcome_cell(&row.after, row.change == OutcomeChangeKind::Regressed),
                render_outcome_source_side("before", &row.before),
                render_outcome_source_side("after", &row.after)
            )
        })
        .collect();
    format!(
        r#"<section class="outcomes"><h2>{}</h2>{caption}{missing}<table class="outcomes-table"><thead><tr><th>Check</th><th>Before</th><th>After</th><th>Change</th><th>Source</th></tr></thead><tbody>{rows}</tbody></table></section>"#,
        esc(&outcomes.title)
    )
}
