use crate::resolution::SnippetSource;
use archlens_report_model::doc::Raw;
use archlens_report_model::records::{
    FramePanelRole, FrameProofLevel, PanelKind, ReportFramePanelInfo, ReportPanel, ResolvedAnchor,
};

pub(super) fn panel_info(
    role: FramePanelRole,
    proof: FrameProofLevel,
    detail: &str,
) -> ReportFramePanelInfo {
    ReportFramePanelInfo {
        role,
        proof,
        proof_detail: detail.into(),
        kind: None,
        guard: None,
        coalesces: None,
        measurements: Vec::new(),
        revision_status: None,
        revision_detail: None,
        direction: None,
        mode: None,
        resource: None,
        version: None,
        load_op: None,
        store_op: None,
        slot: None,
        format: None,
        size: None,
        seeded: None,
        hazard: None,
    }
}

pub(super) fn frame_panel(
    id: &str,
    title: String,
    authored: Option<Raw>,
    info: ReportFramePanelInfo,
    anchors: &[ResolvedAnchor],
    snippets: &mut dyn SnippetSource,
) -> ReportPanel {
    let code = anchors
        .iter()
        .map(|anchor| {
            snippets.snippet(
                anchor.side,
                &anchor.file,
                anchor.line,
                anchor.end_line,
                None,
                anchor.quote.as_deref(),
            )
        })
        .collect();
    ReportPanel {
        id: id.into(),
        kind: PanelKind::Frame,
        title,
        marker: None,
        moved: None,
        authored,
        context: None,
        message: None,
        timing: None,
        frame: Some(info),
        port: None,
        feedback_items: Vec::new(),
        type_def: None,
        arrow_proof: None,
        bundle: None,
        code,
        explore: snippets.explore(anchors),
    }
}
