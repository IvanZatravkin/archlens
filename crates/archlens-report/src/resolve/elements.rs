use archlens_core::js;

use super::feedback::{Picture, by_id, port_id, text_or};
use super::panels::refs;
use super::snippets::{NOT_ANALYSED_TEXT, Snippets, anchor_code};
use crate::check::CheckState;
use crate::engine_anchor::ReportCheckOptions;
use crate::facts::ReportFacts;
use crate::resolution::{SnippetSource, maps, non_null, panel, truthy, truthy_text};
use archlens_report_model::doc::{Raw, RawMap, ReportFileError};
use archlens_report_model::js_raw::{
    js_string, js_string_or_empty, not_a_function, optional_list, same_value_zero,
};
use archlens_report_model::model::{
    ArrowEndpointEvidence, ArrowKind, ArrowProofLevel, ArrowProofModel, BundleMode, ElementKind,
    Marker, Movement, PanelKind, PanelMarker, PanelMessage, PictureLevel, PortModel, ReportElement,
    ReportLane, ReportPanel, ReportPicture, ResolvedAnchor,
};

pub(super) struct Resolver<'a, 'd> {
    state: &'a CheckState,
    options: Option<&'a ReportCheckOptions>,
    snippets: Snippets<'a, 'd>,
    panels: Vec<ReportPanel>,
    /// Lanes as authored; the position is the lane order.
    lanes: Vec<&'a RawMap>,
}

fn element_title(kind: ElementKind, el: &RawMap) -> String {
    match kind {
        ElementKind::Box => text_or(el, "title", "id"),
        ElementKind::Arrow => match truthy(el, "label") {
            Some(Raw::List(list)) => list
                .items
                .iter()
                .map(|item| js_string_or_empty(Some(item)))
                .collect::<Vec<_>>()
                .join(" "),
            Some(label) => js_string(Some(label)),
            None => format!(
                "{}: {} → {}",
                js_string(el.get("kind")),
                js_string(el.get("from")),
                js_string(el.get("to"))
            ),
        },
    }
}

fn endpoints(
    el: &RawMap,
    boxes: &[ReportElement],
) -> (Option<ArrowEndpointEvidence>, Option<ArrowEndpointEvidence>) {
    let model_box = |key: &str| {
        let id = js_string(Some(el.get(key)?));
        boxes.iter().rev().find(|b| b.id == id)
    };
    let port_of = |ports: &[PortModel], key: &str| {
        let id = el.get(key).and_then(Raw::as_str)?;
        ports.iter().find(|p| p.id == id).cloned()
    };
    let endpoint = |found: Option<&ReportElement>, port: Option<PortModel>| {
        Some(ArrowEndpointEvidence {
            box_id: found?.id.clone(),
            box_title: found?.title.clone(),
            port: port?,
        })
    };
    let from_box = model_box("from");
    let to_box = model_box("to");
    let from_endpoint = endpoint(
        from_box,
        from_box.and_then(|b| port_of(&b.outputs, "fromPort")),
    );
    let to_endpoint = endpoint(to_box, to_box.and_then(|b| port_of(&b.inputs, "toPort")));
    (from_endpoint, to_endpoint)
}

impl<'a, 'd> Resolver<'a, 'd> {
    pub(super) fn new(
        state: &'a CheckState,
        options: Option<&'a ReportCheckOptions>,
        facts: &'a ReportFacts<'d>,
        lanes: Vec<&'a RawMap>,
    ) -> Self {
        Self {
            state,
            options,
            snippets: Snippets::new(facts),
            panels: Vec::new(),
            lanes,
        }
    }

    /// The last lane authored with this id, and its position.
    fn lane(&self, id: Option<&Raw>) -> Option<(usize, &'a RawMap)> {
        self.lanes
            .iter()
            .enumerate()
            .rev()
            .find(|(_, l)| same_value_zero(l.get("id"), id))
            .map(|(i, l)| (i, *l))
    }

    fn contract_anchors(&self, spec: Option<&RawMap>) -> &'a [ResolvedAnchor] {
        let state = self.state;
        spec.and_then(|s| state.contract_anchors.get(&s.id))
            .map_or(&[], Vec::as_slice)
    }

    fn element_code_anchors(
        &self,
        picture: &Picture<'a>,
        el: &RawMap,
        anchors: &[ResolvedAnchor],
    ) -> Result<Vec<ResolvedAnchor>, ReportFileError> {
        let mut code_anchors = Vec::new();
        for (end, key, port_key) in [("from", "outputs", "fromPort"), ("to", "inputs", "toPort")] {
            let found = by_id(picture.boxes(), el.get(end));
            let Some((found, wanted)) = found.zip(el.get(port_key)) else {
                continue;
            };
            let mut spec = None;
            for port in optional_list(found.get(key), "specs", "find")? {
                if wanted.as_str() == Some(port_id(port)?.as_str()) {
                    spec = port.as_map();
                    break;
                }
            }
            code_anchors.extend_from_slice(self.contract_anchors(spec));
        }
        code_anchors.extend_from_slice(anchors);
        Ok(code_anchors)
    }

    fn moved_info(&self, el: &RawMap) -> Option<Movement> {
        let moved = truthy(el, "moved")?;
        let label = |end: &str| {
            let lane = self.lane(moved.as_map().and_then(|m| m.get(end)));
            lane.map(|(_, l)| js_string(non_null(l, "label").or_else(|| l.get("id"))))
        };
        Some(Movement {
            from: label("from"),
            to: label("to"),
        })
    }

    fn element(
        &mut self,
        picture: &Picture<'a>,
        kind: ElementKind,
        el: &'a RawMap,
        boxes: &[ReportElement],
    ) -> Result<ReportElement, ReportFileError> {
        let state = self.state;
        let checked = state.elements.get(&el.id);
        let anchors = checked.map_or(&[][..], |c| &c.anchors);
        let message = checked.and_then(|c| c.message.as_ref());
        let id = js_string(el.get("id"));
        let panel_id = format!("{}-{id}", picture.id());
        let title = element_title(kind, el);
        let state_ports = match kind {
            ElementKind::Box => state.box_ports.get(&el.id),
            ElementKind::Arrow => None,
        };
        let mut inputs = Vec::new();
        let mut outputs = Vec::new();
        if let Some(ports) = state_ports {
            inputs = ports.inputs.clone();
            for port in &mut inputs {
                if let Some(entries) = picture.feedback(&id, &port.id) {
                    port.feedback = entries.to_vec();
                }
            }
            outputs = ports.outputs.clone();
            let port_panels = super::panels::port_panels(
                state,
                &mut self.snippets,
                picture,
                el,
                &title,
                &inputs,
                &outputs,
            )?;
            self.panels.extend(port_panels);
        }
        let (from_endpoint, to_endpoint) = endpoints(el, boxes);
        let channel = truthy(el, "channel")
            .and_then(Raw::as_str)
            .and_then(|id| self.options?.channels.iter().find(|c| c.id == id));
        let state_proof = match kind {
            ElementKind::Arrow => picture.info().and_then(|i| i.arrow_proofs.get(&el.id)),
            ElementKind::Box => None,
        };
        let arrow_proof: Option<ArrowProofModel> = state_proof.map(|proof| {
            let mut proof = proof.clone();
            drop_repeated_label(&mut proof);
            if from_endpoint.is_some() {
                proof.from_endpoint = from_endpoint;
            }
            if to_endpoint.is_some() {
                proof.to_endpoint = to_endpoint;
            }
            proof
        });
        let code_anchors = self.element_code_anchors(picture, el, anchors)?;
        let backward = match kind {
            ElementKind::Arrow => picture.is_backward(self.state, &self.lanes, el),
            ElementKind::Box => None,
        };
        let marker = truthy_text(el, "marker");
        let panel_kind = match kind {
            ElementKind::Box => PanelKind::Box,
            ElementKind::Arrow => PanelKind::Arrow,
        };
        let mut new = panel(panel_id.clone(), panel_kind, title.clone());
        new.marker = marker.as_deref().and_then(PanelMarker::from_name);
        new.moved = self.moved_info(el);
        new.authored = truthy(el, "panel").cloned();
        new.message = message.map(|m| PanelMessage {
            id: m.alias.clone(),
            from: m.from.clone().unwrap_or_default(),
            to: m.to.clone().unwrap_or_default(),
            movement: m.link.movement.clone(),
        });
        new.arrow_proof = arrow_proof.clone();
        new.code = anchor_code(&mut self.snippets, &code_anchors);
        new.explore = self.snippets.explore(&code_anchors);
        self.panels.push(new);
        let from = truthy_text(el, "from");
        Ok(ReportElement {
            id,
            kind,
            title,
            sub: truthy_text(el, "sub"),
            lane: truthy_text(el, "lane"),
            row: el.get("row").and_then(Raw::as_num),
            inputs,
            outputs,
            zoom: truthy_text(el, "zoom"),
            to: from.as_ref().map(|_| js_string(el.get("to"))),
            from,
            from_port: truthy_text(el, "fromPort"),
            to_port: truthy_text(el, "toPort"),
            group: truthy_text(el, "group"),
            channel: truthy_text(el, "channel"),
            channel_label: channel.and_then(|c| c.label.clone()),
            backward,
            convert: truthy_text(el, "convert"),
            arrow_kind: truthy_text(el, "kind")
                .as_deref()
                .and_then(ArrowKind::from_name),
            arrow_proof,
            marker: marker.as_deref().and_then(Marker::from_name),
            refs: refs(anchors.iter().filter(|r| r.side == picture.side())),
            panel_id,
        })
    }

    pub(super) fn picture(&mut self, pic: &'a RawMap) -> Result<ReportPicture, ReportFileError> {
        let state = self.state;
        let side = match pic.get("side").and_then(Raw::as_str) {
            Some("base") => archlens_report_model::model::FlowSide::Base,
            _ => archlens_report_model::model::FlowSide::Head,
        };
        let id = js_string(pic.get("id"));
        let info = state.pictures.get(&pic.id);
        let boxes = maps(pic.get("boxes"), "(pic.boxes ?? [])")?;
        let arrows = maps(pic.get("arrows"), "(pic.arrows ?? [])")?;
        let picture = Picture::new(id, side, info, boxes, arrows, state, &self.lanes);
        let mut boxes = Vec::new();
        for el in picture.boxes().to_vec() {
            boxes.push(self.element(&picture, ElementKind::Box, el, &[])?);
        }
        let mut arrows = Vec::new();
        for el in picture.arrows().to_vec() {
            arrows.push(self.element(&picture, ElementKind::Arrow, el, &boxes)?);
        }
        let level = truthy_text(pic, "level")
            .as_deref()
            .and_then(PictureLevel::from_name);
        let bundle = pic.get("bundle").and_then(|b| match b {
            Raw::Bool(flag) => Some(BundleMode::Flag(*flag)),
            Raw::Str(word) if word == "auto" => Some(BundleMode::Auto),
            _ => None,
        });
        let (bundles, bundle_panels) = super::panels::bundles(
            state,
            &mut self.snippets,
            &picture,
            level,
            bundle,
            &arrows,
            &boxes,
        );
        self.panels.extend(bundle_panels);
        let lane_empty = truthy(pic, "laneEmpty").map(|value| {
            value
                .as_map()
                .into_iter()
                .flat_map(|m| m.iter())
                .map(|(lane, text)| (lane.to_string(), js_string(Some(text))))
                .collect()
        });
        let mut elements = boxes;
        elements.extend(arrows);
        Ok(ReportPicture {
            title: text_or(pic, "title", "id"),
            level,
            overview: truthy_text(pic, "overview"),
            bundle,
            empty: truthy_text(pic, "empty"),
            lane_empty,
            elements,
            bundles,
            omitted_links: picture
                .info()
                .map_or_else(Vec::new, |i| i.omitted_links.clone()),
            omitted_notes: picture
                .info()
                .map_or_else(Vec::new, |i| i.omitted_notes.clone()),
            id: picture.id().to_string(),
            side,
        })
    }

    pub(super) fn lanes(&mut self) -> Result<Vec<ReportLane>, ReportFileError> {
        let mut out = Vec::new();
        for l in self.lanes.clone() {
            let id = js_string(l.get("id"));
            let label = text_or(l, "label", "id");
            let resolved = self.state.lanes.get(&id).and_then(Option::as_ref);
            let panel_id = resolved.map(|_| format!("lane-{id}"));
            let context = truthy_text(l, "context");
            if let Some(r) = resolved {
                let mut new = panel(format!("lane-{id}"), PanelKind::Lane, label.clone());
                new.authored = truthy(l, "caption").cloned();
                new.context = context.clone();
                let anchors = std::slice::from_ref(r);
                new.code = anchor_code(&mut self.snippets, anchors);
                new.explore = self.snippets.explore(anchors);
                self.panels.push(new);
            }
            // The page writes NOT_ANALYSED under a lane without a context; an authored copy would
            // show it twice.
            let caption = match &context {
                Some(_) => truthy_text(l, "caption"),
                None => match non_null(l, "caption") {
                    None => None,
                    Some(Raw::Str(text)) => {
                        let stripped = NOT_ANALYSED_TEXT.replace_all(text, " ");
                        Some(js::js_trim(&stripped).to_string()).filter(|c| !c.is_empty())
                    }
                    other => return Err(not_a_function(other, "l.caption?", "replace")),
                },
            };
            out.push(ReportLane {
                id,
                label,
                caption,
                context,
                panel_id,
            });
        }
        Ok(out)
    }

    pub(super) fn types(&mut self) {
        let state = self.state;
        let authored = state.doc.root.get("types").and_then(Raw::as_map);
        for model in &state.types {
            let spec = authored
                .and_then(|types| types.get(&model.id))
                .and_then(Raw::as_map);
            let anchors = self.contract_anchors(spec);
            let mut new = panel(
                model.panel_id.clone(),
                PanelKind::Type,
                js_string(Some(&model.label)),
            );
            new.authored = model.caption.clone().filter(Raw::truthy);
            new.type_def = Some(model.clone());
            new.code = anchor_code(&mut self.snippets, anchors);
            new.explore = self.snippets.explore(anchors);
            self.panels.push(new);
        }
    }

    pub(super) fn into_parts(self) -> (Snippets<'a, 'd>, Vec<ReportPanel>) {
        (self.snippets, self.panels)
    }
}

/// The page writes `not checked` beside each unchecked detail, so the detail does not say it again.
fn drop_repeated_label(proof: &mut ArrowProofModel) {
    fn unlabelled(level: ArrowProofLevel, detail: &mut String) {
        const LABEL: &str = "not checked: ";
        if level == ArrowProofLevel::NotChecked {
            *detail = detail
                .strip_prefix(LABEL)
                .unwrap_or(detail)
                .replace(": not checked: ", ": ")
                .replace("; not checked: ", "; ");
        }
    }
    unlabelled(proof.proof, &mut proof.proof_detail);
    if let Some(check) = &mut proof.type_check {
        unlabelled(check.proof, &mut check.detail);
    }
    if let Some(check) = &mut proof.flow_check {
        unlabelled(check.proof, &mut check.detail);
    }
    if let Some(check) = &mut proof.endpoint_check {
        unlabelled(check.proof, &mut check.detail);
    }
}
