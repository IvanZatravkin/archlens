//! Port of `src/report/report-footer.ts`.

mod summary;

use archlens_core::js::utf16_slice;
use archlens_drawing::escape_xml as esc;
use indexmap::IndexMap;

use archlens_report_model::model::{
    ProofLevel, ReportModel, ReportProofSummary, SYNTACTIC_PROOF_LEVELS, UncoveredFile,
    proof_display,
};
use summary::{FRAME_LEVELS, VERIFIED_LEVELS, arrow_levels, has_authored_labels};

pub use summary::summarize_report_proofs;

#[derive(Clone, Copy, Debug)]
pub struct FooterMeta<'a> {
    pub base_revision: &'a str,
    pub head_revision: &'a str,
    pub revision: Option<&'a str>,
    pub preview_faults: Option<bool>,
}

pub(crate) fn show_verification_footer(model: &ReportModel) -> bool {
    !model.sections.query_only()
        || model.preview_faults == Some(true)
        || !model.types.is_empty()
        || !model.lanes.is_empty()
        || !model.pictures.is_empty()
        || !model.panels.is_empty()
        || has_authored_labels(model)
}

pub(crate) fn also_changed(model: &ReportModel) -> Option<&[UncoveredFile]> {
    (model.revision.is_none() && show_verification_footer(model)).then_some(&model.also)
}

fn count(counts: &IndexMap<ProofLevel, usize>, level: ProofLevel) -> usize {
    counts.get(&level).copied().unwrap_or(0)
}

fn sum_arrow_or_port(counts: &IndexMap<ProofLevel, usize>) -> usize {
    arrow_levels().map(|level| count(counts, level)).sum()
}

fn format_breakdown(counts: &IndexMap<ProofLevel, usize>) -> String {
    let verified: Vec<String> = VERIFIED_LEVELS
        .into_iter()
        .filter(|&level| count(counts, level) > 0)
        .map(|level| {
            format!(
                "{} {}",
                count(counts, level),
                proof_display(level).short_tag
            )
        })
        .collect();
    let total: usize = VERIFIED_LEVELS
        .into_iter()
        .map(|level| count(counts, level))
        .sum();
    let mut parts = vec![if verified.is_empty() {
        format!("{total} verified")
    } else {
        format!("{total} verified ({})", verified.join(", "))
    }];
    parts.extend(
        SYNTACTIC_PROOF_LEVELS
            .iter()
            .copied()
            .chain([
                ProofLevel::NotChecked,
                ProofLevel::Authored,
                ProofLevel::Fault,
            ])
            .map(|level| format!("{} {}", count(counts, level), proof_display(level).label)),
    );
    parts.join(", ")
}

fn format_frame_breakdown(accesses: &IndexMap<ProofLevel, usize>) -> String {
    FRAME_LEVELS
        .into_iter()
        .filter(|&level| count(accesses, level) > 0)
        .map(|level| format!("{} {}", count(accesses, level), proof_display(level).label))
        .collect::<Vec<_>>()
        .join(", ")
}

fn frame_total(accesses: &IndexMap<ProofLevel, usize>) -> usize {
    FRAME_LEVELS
        .into_iter()
        .map(|level| count(accesses, level))
        .sum()
}

impl FooterMeta<'_> {
    fn revision_text(&self) -> String {
        let short = |revision: &str| utf16_slice(revision, 0, Some(9));
        match self.revision.filter(|r| !r.is_empty()) {
            Some(revision) => short(revision),
            None => format!(
                "{}..{}",
                short(self.base_revision),
                short(self.head_revision)
            ),
        }
    }

    fn has_faults(&self, summary: &ReportProofSummary) -> bool {
        summary.fault_count > 0 || self.preview_faults == Some(true)
    }
}

fn plural(count: usize) -> &'static str {
    if count == 1 { "" } else { "s" }
}

/// The footer of the HTML page.
pub fn render_footer_html(summary: &ReportProofSummary, meta: FooterMeta<'_>) -> String {
    let revision = meta.revision_text();
    let has_faults = meta.has_faults(summary);
    let faults = summary.fault_count;
    let status = if has_faults {
        format!(
            "archlens-report check found {faults} fault{} for {revision}:",
            plural(faults)
        )
    } else {
        format!("archlens-report check passed for {revision}:")
    };

    let mut items = vec![
        "<li><b>count scope:</b> drawn picture elements and declared frame accesses in this report; not a source census</li>".to_string(),
        format!(
            "<li><b>arrows ({}):</b> drawn arrows across report pictures; {}</li>",
            sum_arrow_or_port(&summary.arrows),
            esc(&format_breakdown(&summary.arrows))
        ),
        format!(
            "<li><b>ports ({}):</b> declared input/output ports on drawn boxes; {}</li>",
            sum_arrow_or_port(&summary.ports),
            esc(&format_breakdown(&summary.ports))
        ),
    ];
    let frame = format_frame_breakdown(&summary.frame_accesses);
    if !frame.is_empty() {
        items.push(format!(
            "<li><b>frame accesses ({}):</b> declared read/write entries; {}</li>",
            frame_total(&summary.frame_accesses),
            esc(&frame)
        ));
    }
    items.push(format!(
        "<li><b>omitted links between drawn boxes:</b> {} (resolved link records only)</li>",
        summary.omitted_link_count
    ));
    items.push(format!(
        "<li><b>faults:</b> <span{}>{faults}</span> (in this report model)</li>",
        if has_faults { " class=\"fault\"" } else { "" }
    ));
    if !summary.not_checked_reasons.is_empty() {
        items.push(format!(
            "<li><b>not-checked reasons:</b> {}</li>",
            esc(&summary.not_checked_reasons.join("; "))
        ));
    }
    if summary.authored_labels_present {
        items.push(
            "<li><span class=\"au\">authored</span>authored prose and labels are unverified text</li>"
                .to_string(),
        );
    }

    format!(
        "<footer class=\"report-footer\"><p class=\"hint{}\">{}</p><ul class=\"hint report-proof-counts\">{}</ul></footer>",
        if has_faults { " fault" } else { "" },
        esc(&status),
        items.join("")
    )
}

/// The footer lines of `report.txt`.
pub fn render_footer_text(summary: &ReportProofSummary, meta: FooterMeta<'_>) -> Vec<String> {
    let revision = meta.revision_text();
    let faults = summary.fault_count;
    let header = if meta.has_faults(summary) {
        format!(
            "check found {faults} fault{} for {revision}",
            plural(faults)
        )
    } else {
        format!("check passed for {revision}")
    };
    let mut out = vec![
        header,
        "  count scope: drawn picture elements and declared frame accesses in this report; not a source census".to_string(),
        format!(
            "  arrows ({}): drawn arrows across report pictures; {}",
            sum_arrow_or_port(&summary.arrows),
            format_breakdown(&summary.arrows)
        ),
        format!(
            "  ports ({}): declared input/output ports on drawn boxes; {}",
            sum_arrow_or_port(&summary.ports),
            format_breakdown(&summary.ports)
        ),
    ];
    let frame = format_frame_breakdown(&summary.frame_accesses);
    if !frame.is_empty() {
        out.push(format!(
            "  frame accesses ({}): declared read/write entries; {frame}",
            frame_total(&summary.frame_accesses)
        ));
    }
    out.push(format!(
        "  omitted links between drawn boxes: {} (resolved link records only)",
        summary.omitted_link_count
    ));
    out.push(format!("  faults: {faults} (in this report model)"));
    if !summary.not_checked_reasons.is_empty() {
        out.push(format!(
            "  not-checked reasons: {}",
            summary.not_checked_reasons.join("; ")
        ));
    }
    if summary.authored_labels_present {
        out.push("  authored prose/labels: present (unverified text)".to_string());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn footer_reasons_condense_boxed_errors_and_share_the_type_entry() {
        let fixtures: serde_json::Value =
            serde_json::from_str(include_str!("report_footer/testdata/reasons.json"))
                .expect("fixture");
        let model: ReportModel = serde_json::from_value(fixtures["model"].clone()).expect("model");
        let summary = summarize_report_proofs(&model);
        let meta = FooterMeta {
            base_revision: &model.base_revision,
            head_revision: &model.head_revision,
            revision: model.revision.as_deref(),
            preview_faults: model.preview_faults,
        };
        assert_eq!(
            serde_json::to_value(render_footer_text(&summary, meta)).expect("lines"),
            fixtures["text"]
        );
        assert_eq!(render_footer_html(&summary, meta), fixtures["html"]);
    }
}
