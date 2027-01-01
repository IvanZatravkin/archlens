use crate::text_ledger::{Verifier, tag};
use archlens_report_model::js_raw::{inline, or_undefined};
use archlens_report_model::model::{PortDirection, ProofLevel, ReportElement, ReportModel};
use archlens_report_model::records::ReportPicture;

use super::super::format::Boxes;
use super::super::ports::{box_port, format_arrow_wire, resolve_arrow_endpoints};

pub(super) struct ArrowVerify<'model, 'boxes> {
    model: &'model ReportModel,
    index: usize,
    picture: &'model ReportPicture,
    boxes: &'boxes Boxes<'model>,
}

impl<'model, 'boxes> ArrowVerify<'model, 'boxes> {
    pub(super) fn new(
        model: &'model ReportModel,
        index: usize,
        picture: &'model ReportPicture,
        boxes: &'boxes Boxes<'model>,
    ) -> Self {
        Self {
            model,
            index,
            picture,
            boxes,
        }
    }
}

pub(super) fn verify_arrow(
    ctx: &ArrowVerify<'_, '_>,
    e: &ReportElement,
    key: &str,
    label: &str,
    check: &mut Verifier<'_>,
) {
    let model = ctx.model;
    let index = ctx.index;
    let picture = ctx.picture;
    let boxes = ctx.boxes;
    let ends = resolve_arrow_endpoints(e, boxes);
    let proof = e.arrow_proof.as_ref();
    if model.preview_faults != Some(true) && proof.map(|p| p.proof) != Some(ProofLevel::Fault) {
        let sides = [
            ("output", PortDirection::Output, &e.from, &e.from_port),
            ("input", PortDirection::Input, &e.to, &e.to_port),
        ];
        for (name, direction, element, port) in sides {
            let Some(port) = port else { continue };
            if box_port(boxes, element, direction, Some(port)).is_none() {
                check.drops.push(format!(
                    "missing owned {name} port {}/{}.{port} for arrow {}",
                    picture.id,
                    or_undefined(element),
                    e.id
                ));
            }
        }
    }
    if let Ok(Some(wire)) = format_arrow_wire(e, boxes) {
        check.lines(key, &format!("{label} wire"), &[wire]);
    }
    if let Some(endpoint) = ends.single_endpoint {
        check.lines(
            &format!("pic[{index}]:endpoint:{}", e.id),
            &format!("{label} single-endpoint check"),
            &[endpoint],
        );
    }
    if let Some(convert) = convert_text(e) {
        check.lines(
            key,
            &format!("{label} convert"),
            &[format!("convert (authored): {convert}")],
        );
    }
    let types = proof.and_then(|p| p.type_check.as_ref());
    let flow = proof.and_then(|p| p.flow_check.as_ref());
    check.lines(
        &format!("pic[{index}]:proof:{}", e.id),
        &format!("{label} proof"),
        &[
            proof.map_or_else(
                || "proof [authored]".to_string(),
                |p| format!("proof {} ({})", tag(p.proof), inline(&p.proof_detail)),
            ),
            types.map_or_else(String::new, |t| {
                format!("type {}: {}", tag(t.proof), inline(&t.detail))
            }),
            flow.map_or_else(String::new, |f| {
                format!("flow {}: {}", tag(f.proof), inline(&f.detail))
            }),
        ],
    );
}

pub(in crate::text) fn convert_text(e: &ReportElement) -> Option<&str> {
    let types = e.arrow_proof.as_ref().and_then(|p| p.type_check.as_ref());
    e.convert
        .as_deref()
        .or(types.and_then(|t| t.convert.as_deref()))
        .filter(|c| !c.is_empty())
}
