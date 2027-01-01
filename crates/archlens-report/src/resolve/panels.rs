use std::collections::HashSet;

use indexmap::IndexMap;

use super::feedback::{Picture, port_specs};
use super::snippets::{Snippets, anchor_code, index};
use crate::check::CheckState;
use crate::resolution::{SnippetSource, panel, truthy};
use archlens_report_model::contract_proof::{
    ArrowBundleSelection, select_arrow_bundles, worst_proof,
};
use archlens_report_model::doc::{RawMap, ReportFileError};
use archlens_report_model::js_raw::js_string;
use archlens_report_model::model::{
    ArrowProofLevel, ArrowProofModel, BundleItem, FeedbackItem, PanelBundle, PanelKind,
    PortBundleSummary, PortDirection, PortModel, ProofLevel, ReportElement, ReportPanel,
    ResolvedAnchor,
};

/// `basename:lines` per anchored file, for an element's footer.
pub(super) fn refs<'r>(anchors: impl Iterator<Item = &'r ResolvedAnchor>) -> Vec<String> {
    let mut by_file: IndexMap<&str, Vec<String>> = IndexMap::new();
    for r in anchors {
        by_file
            .entry(&r.file)
            .or_default()
            .push(if r.line == r.end_line {
                r.line.to_string()
            } else {
                format!("{}-{}", r.line, r.end_line)
            });
    }
    by_file
        .into_iter()
        .map(|(file, lines)| {
            let name = file.rsplit('/').next().unwrap_or_default();
            format!("{name}:{}", lines.join(","))
        })
        .collect()
}

fn unique_anchors<'r>(
    lists: impl IntoIterator<Item = &'r [ResolvedAnchor]>,
) -> Vec<ResolvedAnchor> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for r in lists.into_iter().flatten() {
        let quote = r.quote.as_deref().unwrap_or_default();
        if seen.insert((index(r.side), &r.file, r.line, r.end_line, quote)) {
            out.push(r.clone());
        }
    }
    out
}

pub(super) fn port_panels(
    state: &CheckState,
    snippets: &mut Snippets<'_, '_>,
    picture: &Picture<'_>,
    element: &RawMap,
    title: &str,
    inputs: &[PortModel],
    outputs: &[PortModel],
) -> Result<Vec<ReportPanel>, ReportFileError> {
    let mut panels = Vec::new();
    let specs = [
        port_specs(element, "inputs")?,
        port_specs(element, "outputs")?,
    ];
    for port in inputs.iter().chain(outputs) {
        let (direction, word) = match port.direction {
            PortDirection::Input => (0, "in"),
            PortDirection::Output => (1, "out"),
        };
        let spec = specs[direction]
            .iter()
            .rev()
            .find(|(id, _)| *id == port.id)
            .map(|(_, spec)| *spec);
        let authored_arrow = |id: &str| {
            picture
                .arrows()
                .iter()
                .rev()
                .find(|a| js_string(a.get("id")) == id)
                .copied()
        };
        let feedback_items: Vec<FeedbackItem> = port
            .feedback
            .iter()
            .map(|entry| {
                let proof = authored_arrow(&entry.arrow_id)
                    .and_then(|a| picture.info()?.arrow_proofs.get(&a.id));
                FeedbackItem {
                    arrow_id: entry.arrow_id.clone(),
                    label: entry.label.clone(),
                    proof: entry.proof,
                    panel_id: format!("{}-{}", picture.id(), entry.arrow_id),
                    type_check: proof.and_then(|p| p.type_check.clone()),
                    flow_check: proof.and_then(|p| p.flow_check.clone()),
                }
            })
            .collect();
        let fed = port.feedback.iter().map(|entry| {
            authored_arrow(&entry.arrow_id)
                .and_then(|a| state.elements.get(&a.id))
                .map_or(&[][..], |e| &e.anchors)
        });
        let contract = spec
            .and_then(|s| state.contract_anchors.get(&s.id))
            .map_or(&[][..], Vec::as_slice);
        let anchors = unique_anchors([contract].into_iter().chain(fed));
        let mut new = panel(
            port.panel_id.clone(),
            PanelKind::Port,
            format!("{title} · {word} {}", port.name),
        );
        new.authored = spec.and_then(|s| truthy(s, "caption")).cloned();
        new.port = Some(port.clone());
        new.feedback_items = feedback_items;
        new.code = anchor_code(snippets, &anchors);
        new.explore = snippets.explore(&anchors);
        panels.push(new);
    }
    Ok(panels)
}

fn element_anchors<'a>(state: &'a CheckState, element: Option<&RawMap>) -> &'a [ResolvedAnchor] {
    element
        .and_then(|e| state.elements.get(&e.id))
        .map_or(&[], |e| &e.anchors)
}

struct BundlePanelInput<'a> {
    panel_id: String,
    selection: &'a ArrowBundleSelection,
    from_box: Option<&'a ReportElement>,
    to_box: Option<&'a ReportElement>,
    members: &'a [&'a ReportElement],
    proof: ArrowProofLevel,
}

fn build_bundle_panel(
    state: &CheckState,
    snippets: &mut Snippets<'_, '_>,
    picture: &Picture<'_>,
    input: BundlePanelInput<'_>,
) -> ReportPanel {
    let BundlePanelInput {
        panel_id,
        selection,
        from_box,
        to_box,
        members,
        proof,
    } = input;
    let from_title = from_box
        .map(|b| &b.title)
        .or(selection.from.as_ref())
        .cloned();
    let to_title = to_box.map(|b| &b.title).or(selection.to.as_ref()).cloned();
    let level_of = |a: &ReportElement| {
        a.arrow_proof
            .as_ref()
            .map_or(ProofLevel::Authored, |p| p.proof)
    };
    let anchors = unique_anchors(members.iter().map(|a| {
        let spec = picture
            .arrows()
            .iter()
            .rev()
            .find(|spec| js_string(spec.get("id")) == a.id)
            .copied();
        element_anchors(state, spec)
    }));
    let items = members
        .iter()
        .map(|a| {
            let port = |ports: Option<&Vec<PortModel>>, id: &Option<String>| {
                let id = id.as_ref()?;
                ports?.iter().find(|p| &p.id == id).cloned()
            };
            let checked = a.arrow_proof.as_ref();
            BundleItem {
                arrow_title: a.title.clone(),
                from_port: port(from_box.map(|b| &b.outputs), &a.from_port),
                to_port: port(to_box.map(|b| &b.inputs), &a.to_port),
                proof: level_of(a),
                proof_detail: checked
                    .map_or_else(|| "authored wire".into(), |p| p.proof_detail.clone()),
                type_check: checked.and_then(|p| p.type_check.clone()),
                flow_check: checked.and_then(|p| p.flow_check.clone()),
            }
        })
        .collect();
    let mut new = panel(
        panel_id,
        PanelKind::Bundle,
        // `String(undefined)`, as the TypeScript's template names an end an arrow lacks.
        format!(
            "{} → {} ({} wires)",
            from_title.as_deref().unwrap_or("undefined"),
            to_title.as_deref().unwrap_or("undefined"),
            members.len()
        ),
    );
    new.arrow_proof = Some(ArrowProofModel {
        proof,
        proof_detail: format!(
            "{} bundled wires (worst proof: {})",
            members.len(),
            proof.as_str()
        ),
        reason: None,
        matched_sites: None,
        type_check: None,
        flow_check: None,
        corroboration: None,
        endpoint_check: None,
        from_endpoint: None,
        to_endpoint: None,
        reason_before_detail: false,
    });
    new.bundle = Some(PanelBundle {
        from_title,
        to_title,
        items,
    });
    new.code = anchor_code(snippets, &anchors);
    new.explore = snippets.explore(&anchors);
    new
}

pub(super) fn bundles(
    state: &CheckState,
    snippets: &mut Snippets<'_, '_>,
    picture: &Picture<'_>,
    level: Option<archlens_report_model::model::PictureLevel>,
    bundle: Option<archlens_report_model::model::BundleMode>,
    arrows: &[ReportElement],
    boxes: &[ReportElement],
) -> (Vec<PortBundleSummary>, Vec<ReportPanel>) {
    let mut bundles = Vec::new();
    let mut panels = Vec::new();
    for selection in select_arrow_bundles(level, bundle, arrows, boxes) {
        let members: Vec<&ReportElement> = arrows
            .iter()
            .filter(|a| selection.arrow_ids.contains(&a.id))
            .collect();
        let from_box = boxes
            .iter()
            .rev()
            .find(|b| Some(b.id.as_str()) == selection.from.as_deref());
        let to_box = boxes
            .iter()
            .rev()
            .find(|b| Some(b.id.as_str()) == selection.to.as_deref());
        let levels: Vec<ArrowProofLevel> = members
            .iter()
            .map(|a| {
                a.arrow_proof
                    .as_ref()
                    .map_or(ProofLevel::Authored, |p| p.proof)
            })
            .collect();
        let proof = worst_proof(&levels);
        let panel_id = format!("{}-bundle-{}", picture.id(), selection.key);
        bundles.push(PortBundleSummary {
            id: selection.key.clone(),
            from: selection.from.clone(),
            to: selection.to.clone(),
            arrow_ids: selection.arrow_ids.clone(),
            port_names: selection.port_names.clone(),
            label: selection.label.clone(),
            proof,
            panel_id: panel_id.clone(),
        });
        panels.push(build_bundle_panel(
            state,
            snippets,
            picture,
            BundlePanelInput {
                panel_id,
                selection: &selection,
                from_box,
                to_box,
                members: &members,
                proof,
            },
        ));
    }
    (bundles, panels)
}
