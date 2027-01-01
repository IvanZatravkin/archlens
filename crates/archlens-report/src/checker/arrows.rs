//! The proof level of every drawn arrow, the call links a picture leaves out, and `--strict`.

use std::rc::Rc;

use archlens_engine::graph::Engine;
use indexmap::{IndexMap, IndexSet};

use super::keys::{lookup, prop};
use super::{CheckedPictureInfo, Checker};
use crate::anchor_visit::side_of;
use crate::call_check::{
    ArrowCallCheckResult, BoxScopeResult, CallSideIndex, build_box_scopes, build_call_side_index,
    check_picture_arrow_call, check_picture_arrow_return,
};
use crate::section::ArrowEvidence;
use crate::ts_receipt::scoped_return_checker;
use archlens_report_model::doc::{NodeId, Raw, RawMap, ReportFileError};
use archlens_report_model::js_raw::{js_string, optional_list};
use archlens_report_model::records::{
    ArrowFlowCheck, ArrowProofModel, FindingLevel, FlowSide, ProofLevel, ResolvedAnchor,
    proof_display,
};

mod flow;
mod omissions;
mod wiring;

fn proof(level: ProofLevel, detail: impl Into<String>, reason: Option<&str>) -> ArrowProofModel {
    ArrowProofModel {
        proof: level,
        proof_detail: detail.into(),
        reason: reason.map(str::to_string),
        matched_sites: None,
        type_check: None,
        flow_check: None,
        corroboration: None,
        endpoint_check: None,
        from_endpoint: None,
        to_endpoint: None,
        reason_before_detail: false,
    }
}

fn flow(level: ProofLevel, detail: impl Into<String>, reason: Option<&str>) -> ArrowFlowCheck {
    ArrowFlowCheck {
        proof: level,
        reason: reason.map(str::to_string),
        detail: detail.into(),
        resource: None,
        host_site: None,
        reason_after_detail: false,
    }
}

fn unbacked(kind: &str) -> ArrowFlowCheck {
    let label = proof_display(ProofLevel::NotChecked).label;
    flow(
        ProofLevel::NotChecked,
        format!("{label}: unbacked {kind} arrow"),
        Some("unbacked"),
    )
}

fn no_engine_detail(side: FlowSide) -> String {
    let label = proof_display(ProofLevel::NotChecked).label;
    format!("{label}: no code analysis engine at {}", side.as_str())
}

fn message_detail(alias: &str, movement: &str) -> String {
    let label = proof_display(ProofLevel::VerifiedMessage).label;
    format!("{label}: {alias} ({movement})")
}

/// What the arrows of one picture are checked against.
struct Picture<'p, 'a> {
    side: FlowSide,
    id: String,
    boxes: Vec<(Option<&'a Raw>, &'a Raw)>,
    frame: Option<ArrowEvidence<'p>>,
    index: Option<(&'p CallSideIndex<'p>, BoxScopeResult)>,
}

/// One arrow with both boxes found.
struct Arrow<'a> {
    spec: &'a RawMap,
    from: &'a Raw,
    to: &'a Raw,
    from_id: String,
    to_id: String,
    what: String,
    anchors: Vec<ResolvedAnchor>,
}

impl Arrow<'_> {
    fn kind(&self) -> Option<&str> {
        self.spec.get("kind").and_then(Raw::as_str)
    }

    fn is_message(&self) -> bool {
        matches!(self.kind(), Some("message" | "transfer"))
    }
}

/// The NodeId of an authored box; a box that is not a mapping is a key of nothing.
fn node(value: &Raw) -> NodeId {
    value.as_map().map_or(NodeId::MAX, |map| map.id)
}

impl<'a> Checker<'a> {
    pub(crate) fn check_arrows<'e>(
        &mut self,
        evidence: impl Fn(FlowSide) -> Option<ArrowEvidence<'e>>,
    ) -> Result<(), ReportFileError> {
        let pictures: Vec<(&'a RawMap, FlowSide)> = self
            .pictures()
            .into_iter()
            .filter_map(|p| side_of(p.get("side")).map(|side| (p, side)))
            .collect();
        let engine = |side| {
            pictures
                .iter()
                .any(|&(_, s)| s == side)
                .then(|| self.engines.engine_for(side))
                .flatten()
        };
        let engines: [Option<Rc<Engine>>; 2] = [engine(FlowSide::Base), engine(FlowSide::Head)];
        let indexes: [Option<CallSideIndex<'_>>; 2] = [
            engines[0]
                .as_deref()
                .map(|e| build_call_side_index(e, FlowSide::Base)),
            engines[1]
                .as_deref()
                .map(|e| build_call_side_index(e, FlowSide::Head)),
        ];
        for (picture, side) in pictures {
            let index = indexes[usize::from(side == FlowSide::Head)].as_ref();
            self.check_picture_arrows(picture, side, index, evidence(side))?;
        }
        Ok(())
    }

    /// `elements.get(element)?.anchors ?? anchorsMap.get(element) ?? []`.
    fn anchors_of(&self, element: NodeId) -> Vec<ResolvedAnchor> {
        self.elements
            .get(&element)
            .map(|e| &e.anchors)
            .or_else(|| self.element_anchors.get(&element))
            .cloned()
            .unwrap_or_default()
    }

    fn check_picture_arrows<'p>(
        &mut self,
        picture: &'a RawMap,
        side: FlowSide,
        index: Option<&'p CallSideIndex<'p>>,
        frame: Option<ArrowEvidence<'p>>,
    ) -> Result<(), ReportFileError> {
        let boxes = optional_list(picture.get("boxes"), "(pic.boxes ?? [])", "map")?;
        let by_id: Vec<(Option<&Raw>, &Raw)> = boxes.iter().map(|b| (prop(b, "id"), b)).collect();
        let colliding = self.colliding_box_ids.get(&picture.id).cloned();
        let index = index.filter(|_| colliding.is_none()).map(|index| {
            let anchors: IndexMap<String, Vec<ResolvedAnchor>> = boxes
                .iter()
                .map(|b| (js_string(prop(b, "id")), self.anchors_of(node(b))))
                .collect();
            (index, build_box_scopes(picture, &anchors, index))
        });
        if let Some((_, scopes)) = &index {
            self.findings.extend(scopes.findings.iter().cloned());
        }
        let shared = Picture {
            side,
            id: js_string(picture.get("id")),
            boxes: by_id,
            frame,
            index,
        };
        let mut info = CheckedPictureInfo::default();
        let mut drawn = IndexSet::new();
        for authored in optional_list(picture.get("arrows"), "(pic.arrows ?? [])", "map")? {
            let Some(spec) = authored.as_map() else {
                continue;
            };
            let end = |key| {
                spec.get(key)
                    .filter(|v| v.truthy())
                    .and_then(|v| lookup(&shared.boxes, Some(v)).copied())
                    .filter(|b| b.truthy())
            };
            let (Some(from), Some(to)) = (end("from"), end("to")) else {
                continue;
            };
            let from_id = js_string(prop(from, "id"));
            let to_id = js_string(prop(to, "id"));
            drawn.insert(format!("{from_id}\0{to_id}"));
            let arrow = Arrow {
                spec,
                from,
                to,
                from_id,
                to_id,
                what: format!("{}/arrow {}", shared.id, js_string(spec.get("id"))),
                anchors: self.anchors_of(spec.id),
            };
            if colliding
                .as_ref()
                .is_some_and(|set| set.contains(&arrow.from_id) || set.contains(&arrow.to_id))
            {
                info.arrow_proofs.insert(
                    spec.id,
                    proof(
                        ProofLevel::NotChecked,
                        "not checked: box id collides with another value's text",
                        Some("colliding-box-id"),
                    ),
                );
                continue;
            }
            if let Some(proof) = self.check_arrow(&shared, &arrow)? {
                info.arrow_proofs.insert(spec.id, proof);
            }
        }
        if colliding.is_none() {
            self.check_omitted(picture, &shared, &drawn, &mut info);
        }
        self.picture_infos.insert(picture.id, info);
        Ok(())
    }

    fn call_or_return(
        &self,
        shared: &Picture<'_, 'a>,
        arrow: &Arrow<'a>,
        index: &CallSideIndex<'_>,
        scopes: &BoxScopeResult,
    ) -> ArrowCallCheckResult {
        if arrow.kind() == Some("return") {
            let checker = scoped_return_checker(self.engines.query_for(shared.side));
            check_picture_arrow_return(
                arrow.spec,
                &arrow.from_id,
                &arrow.to_id,
                &arrow.anchors,
                index,
                scopes,
                Some(&*checker),
            )
        } else {
            check_picture_arrow_call(
                arrow.spec,
                &arrow.from_id,
                &arrow.to_id,
                &arrow.anchors,
                index,
                scopes,
                Some(self.facts.side(shared.side)),
            )
        }
    }

    /// `--strict`: every arrow that is not proved becomes a failure or an unknown.
    pub(super) fn apply_strict(&mut self) {
        for picture in self.pictures() {
            let arrows = picture.get("arrows").and_then(Raw::as_list);
            for authored in arrows.into_iter().flat_map(|list| &list.items) {
                let Some(arrow) = authored.as_map() else {
                    continue;
                };
                let checked = self
                    .picture_infos
                    .get(&picture.id)
                    .and_then(|info| info.arrow_proofs.get(&arrow.id));
                let level = checked.map_or(ProofLevel::Authored, |p| p.proof);
                let detail = checked.map(|p| p.proof_detail.clone());
                let what = format!(
                    "{}/arrow {}",
                    js_string(picture.get("id")),
                    js_string(arrow.get("id"))
                );
                if level == ProofLevel::Fault {
                    if !self.has_failure(|w| w == what) {
                        self.faulted(&what, detail.unwrap_or_else(|| "fault arrow".into()));
                    }
                } else if matches!(level, ProofLevel::NotChecked | ProofLevel::Authored) {
                    let message =
                        detail.unwrap_or_else(|| "authored arrow without code proof".into());
                    let warning = self.findings.iter_mut().find(|f| {
                        f.level == FindingLevel::Warn && f.what == what && f.message == message
                    });
                    match warning {
                        Some(warning) => warning.level = FindingLevel::Unknown,
                        None => self.unknown(&what, message),
                    }
                }
            }
        }
    }
}
