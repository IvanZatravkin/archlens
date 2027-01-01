//! The second pass: each picture's box ports, then the arrows that join them. TypeScript pairs are
//! collected from every picture and sent to the compiler once a side before any pair is judged.

use archlens_core::js;
use indexmap::{IndexMap, IndexSet};

mod compiler;
mod pairs_by_port;

use super::port::{Checked, PortSite};
use super::sides::TypeSource;
use super::signature::{signatures_name, unshown_detail};
use super::{ArrowWiring, BoxPorts, Checker, prop};
use crate::contract_proof::{WgslSlotInfo, normalize_port_id};
use crate::ts_assignability::{TsAssignabilityCheck, TsAssignabilityOutcome};
use archlens_report_model::contract_proof::is_verified_proof;
use archlens_report_model::doc::{NodeId, Raw, RawMap, ReportFileError};
use archlens_report_model::js_raw::{
    js_length, js_string, optional_list, same_value_zero, strict_eq, unreadable,
};
use archlens_report_model::records::{ArrowTypeCheck, FlowSide, PortDirection, PortProofLevel};

/// The checked ports of a box, in authored order.
#[derive(Default)]
struct CheckedBox {
    inputs: Vec<Checked>,
    outputs: Vec<Checked>,
}

/// An arrow with both ends on checked ports, judged once the TypeScript pairs are answered.
pub(super) struct Pair {
    pub key: String,
    pub side: FlowSide,
    pub what: String,
    pub arrow: NodeId,
    /// The trimmed `convert` text, empty when there is none.
    pub convert: String,
    pub from_box: String,
    pub to_box: String,
    pub out_port: Checked,
    pub in_port: Checked,
    pub message_id: Option<String>,
}

impl Pair {
    /// Whether the verdict is settled without comparing the two types.
    fn settled_before_types(&self) -> bool {
        let (out, inn) = (&self.out_port.model, &self.in_port.model);
        out.proof == PortProofLevel::Fault
            || inn.proof == PortProofLevel::Fault
            || !self.convert.is_empty()
            || same_present(&out.message_id, &inn.message_id)
            || same_present(&out.type_ref, &inn.type_ref)
    }

    fn ts_check(&self) -> Option<TsAssignabilityCheck> {
        match (&self.out_port.source, &self.in_port.source) {
            (Some(TypeSource::Ts(source)), Some(TypeSource::Ts(target)))
                if !self.settled_before_types() =>
            {
                Some(TsAssignabilityCheck {
                    key: self.key.clone(),
                    source: source.clone(),
                    target: target.clone(),
                })
            }
            _ => None,
        }
    }
}

/// `a !== undefined && a === b`.
pub(super) fn same_present(a: &Option<Raw>, b: &Option<Raw>) -> bool {
    a.is_some() && strict_eq(a.as_ref(), b.as_ref())
}

/// What the compiler answered for the pairs.
#[derive(Default)]
pub(super) struct TsAnswers {
    /// The caller has no TypeScript checker.
    pub unavailable: bool,
    pub outcomes: IndexMap<String, TsAssignabilityOutcome>,
}

type PictureResults = (
    IndexMap<NodeId, BoxPorts>,
    IndexMap<NodeId, ArrowWiring>,
    IndexMap<NodeId, WgslSlotInfo>,
);

#[derive(Default)]
struct PictureCollection {
    box_ports: IndexMap<NodeId, BoxPorts>,
    wiring: IndexMap<NodeId, ArrowWiring>,
    slots: IndexMap<NodeId, WgslSlotInfo>,
    pairs: Vec<Pair>,
    /// Ports whose only evidence is that their type exists, by box, direction and id.
    unshown: Vec<(NodeId, PortDirection, String, String)>,
}

#[derive(Clone, Copy)]
struct PictureIdentity<'a> {
    index: usize,
    side: FlowSide,
    id: &'a str,
}

/// `(value ?? [])` of `for (const item of value)`.
fn iterated(value: Option<&Raw>, expression: &str) -> Result<Vec<Raw>, ReportFileError> {
    match value {
        None | Some(Raw::Null) => Ok(Vec::new()),
        Some(Raw::List(list)) => Ok(list.items.clone()),
        Some(Raw::Str(text)) => Ok(text.chars().map(|c| Raw::Str(c.to_string())).collect()),
        Some(_) => Err(ReportFileError(format!("{expression} is not iterable"))),
    }
}

/// `value?.length` read as a condition.
fn has_length(value: Option<&Raw>) -> Result<bool, ReportFileError> {
    Ok(match value {
        None | Some(Raw::Null) => false,
        value => js_length(value)?.is_some_and(|length| length != 0.0 && !length.is_nan()),
    })
}

/// The map items of a list whose every item TypeScript reads `key` of.
fn maps<'a>(items: &'a [Raw], key: &str) -> Result<Vec<&'a RawMap>, ReportFileError> {
    items
        .iter()
        .filter_map(|item| match item {
            Raw::Null => Some(Err(unreadable(Some(item), key))),
            item => item.as_map().map(Ok),
        })
        .collect()
}

/// The value the last map with this id carries, as `new Map` keeps it.
fn by_id<'a>(maps: &[&'a RawMap], id: Option<&Raw>) -> Option<&'a RawMap> {
    maps.iter()
        .rev()
        .copied()
        .find(|map| same_value_zero(map.get("id"), id))
}

impl Checker<'_, '_, '_> {
    pub(super) fn check_pictures(&mut self) -> Result<PictureResults, ReportFileError> {
        let doc = self.doc;
        let lanes = maps(
            optional_list(doc.root.get("lanes"), "(doc.lanes ?? [])", "map")?,
            "id",
        )?;
        let pictures = optional_list(doc.root.get("pictures"), "(doc.pictures ?? [])", "map")?;
        let picture_ids = pictures
            .iter()
            .map(|picture| match picture {
                Raw::Null => Err(unreadable(Some(picture), "id")),
                picture => Ok(prop(picture, "id")),
            })
            .collect::<Result<Vec<_>, _>>()?;
        let mut collected = PictureCollection::default();
        for (picture_index, picture) in pictures.iter().enumerate() {
            let Some(picture) = picture.as_map() else {
                continue;
            };
            let side = match picture.get("side").and_then(Raw::as_str) {
                Some("base") => FlowSide::Base,
                Some("head") => FlowSide::Head,
                _ => continue,
            };
            let picture_id = js_string(picture.get("id"));
            let identity = PictureIdentity {
                index: picture_index,
                side,
                id: &picture_id,
            };
            if let Some(overview) = picture.get("overview")
                && !is_picture(&picture_ids, overview)
            {
                let detail = format!(
                    "overview \"{}\" is not a declared picture",
                    js_string(Some(overview))
                );
                self.fail(&format!("picture {picture_id}"), &detail);
            }
            self.check_picture(identity, picture, &picture_ids, &lanes, &mut collected)?;
        }

        let (host, answers) = compiler::ask_compiler(self.options.host.take(), &collected.pairs);
        self.options.host = host;
        for pair in &collected.pairs {
            let type_check = self.evaluate_pair(pair, &answers)?;
            if type_check.proof == PortProofLevel::Fault {
                self.fail(&pair.what, &type_check.detail);
            } else if is_verified_proof(type_check.proof) {
                self.pass(&pair.what, &type_check.detail);
            }
            collected.wiring.insert(
                pair.arrow,
                ArrowWiring {
                    proof: type_check.proof,
                    proof_detail: type_check.detail.clone(),
                    type_check: Some(type_check),
                    message_id: pair.message_id.clone(),
                },
            );
        }
        // After the wires are judged: a wire compares the two types, not what each box does.
        for (element, direction, id, what) in collected.unshown {
            let port = collected.box_ports.get_mut(&element).and_then(|ports| {
                let side = match direction {
                    PortDirection::Input => &mut ports.inputs,
                    PortDirection::Output => &mut ports.outputs,
                };
                side.iter_mut().find(|port| port.id == id)
            });
            let Some(port) = port else { continue };
            port.proof = PortProofLevel::NotChecked;
            port.proof_detail = unshown_detail(direction);
            let detail = port.proof_detail.clone();
            self.warn(&what, &detail);
        }
        Ok((collected.box_ports, collected.wiring, collected.slots))
    }

    fn check_picture(
        &mut self,
        identity: PictureIdentity<'_>,
        picture: &RawMap,
        picture_ids: &[Option<&Raw>],
        lanes: &[&RawMap],
        collected: &mut PictureCollection,
    ) -> Result<(), ReportFileError> {
        let boxes = maps(optional_list(picture.get("boxes"), "boxes", "map")?, "id")?;
        let arrows = maps(
            optional_list(picture.get("arrows"), "arrows", "entries")?,
            "from",
        )?;
        let arrows_at = pairs_by_port::arrows_by_port(&arrows);

        let mut checked_boxes: IndexMap<NodeId, CheckedBox> = IndexMap::new();
        for &element in &boxes {
            let box_id = id_text_of(element);
            if let Some(zoom) = element.get("zoom")
                && !is_picture(picture_ids, zoom)
            {
                let detail = format!(
                    "zoom \"{}\" is not a declared picture",
                    js_string(Some(zoom))
                );
                self.fail(&format!("{}/box {box_id}", identity.id), &detail);
            }
            if !has_length(element.get("inputs"))? && !has_length(element.get("outputs"))? {
                continue;
            }
            let what = format!("{}/box {box_id}", identity.id);
            let box_anchors = match self.options.anchors.get(&element.id) {
                Some(cached) => cached.clone(),
                None => self.resolve_spec_anchors(element, &what)?,
            };
            let context = element
                .get("lane")
                .filter(|lane| lane.truthy())
                .and_then(|lane| by_id(lanes, Some(lane)))
                .and_then(|lane| lane.get("context"))
                .filter(|context| context.truthy());
            let mut checked = CheckedBox::default();
            for (direction, key, label) in [
                (PortDirection::Input, "inputs", "input"),
                (PortDirection::Output, "outputs", "output"),
            ] {
                let mut seen = IndexSet::new();
                for spec in iterated(element.get(key), "(specs ?? [])")? {
                    let named = spec.as_map().and_then(|spec| {
                        let name = spec.get("name")?.as_str()?;
                        (!js::js_trim(name).is_empty()).then_some((spec, name))
                    });
                    let Some((spec, name)) = named else {
                        self.fail(&what, &format!("{label} port requires a nonempty name"));
                        continue;
                    };
                    let id = normalize_port_id(spec)?;
                    if !seen.insert(id.clone()) {
                        self.fail(&what, &format!("duplicate {label} port id \"{id}\""));
                        continue;
                    }
                    let connected = arrows_at
                        .get(&(box_id.clone(), direction == PortDirection::Input, id))
                        .map_or(&[][..], Vec::as_slice);
                    let site = PortSite {
                        side: identity.side,
                        picture: identity.id,
                        box_id: box_id.clone(),
                        context,
                        direction,
                        box_anchors: &box_anchors,
                        arrows: connected,
                    };
                    let port = self.verify_port(&site, spec, name)?;
                    if port.type_only && is_verified_proof(port.model.proof) {
                        let signatures = self.box_signatures(site.side, site.box_anchors);
                        let referenced = self.referenced_type(spec);
                        if referenced
                            .is_some_and(|model| !signatures_name(&signatures, direction, model))
                        {
                            collected.unshown.push((
                                element.id,
                                direction,
                                port.model.id.clone(),
                                format!("{what}.{label}s[{}]", port.model.id),
                            ));
                        }
                    }
                    if let Some(slot) = self.resolved_slot_by_spec.get(&spec.id) {
                        collected.slots.insert(spec.id, *slot);
                    }
                    match direction {
                        PortDirection::Input => checked.inputs.push(port),
                        PortDirection::Output => checked.outputs.push(port),
                    }
                }
            }
            let models = |ports: &[Checked]| ports.iter().map(|p| p.model.clone()).collect();
            collected.box_ports.insert(
                element.id,
                BoxPorts {
                    inputs: models(&checked.inputs),
                    outputs: models(&checked.outputs),
                },
            );
            checked_boxes.insert(element.id, checked);
        }

        for (arrow_index, &arrow) in arrows.iter().enumerate() {
            if let Some(pair) = self.check_arrow(
                identity,
                arrow_index,
                arrow,
                &boxes,
                &checked_boxes,
                &mut collected.wiring,
            ) {
                collected.pairs.push(pair);
            }
        }
        Ok(())
    }

    /// Judges an arrow that names a port and needs no type comparison, or returns it as a pair.
    fn check_arrow(
        &mut self,
        identity: PictureIdentity<'_>,
        arrow_index: usize,
        arrow: &RawMap,
        boxes: &[&RawMap],
        checked_boxes: &IndexMap<NodeId, CheckedBox>,
        wiring: &mut IndexMap<NodeId, ArrowWiring>,
    ) -> Option<Pair> {
        match pairs_by_port::resolve_arrow(
            identity.side,
            identity.id,
            (identity.index, arrow_index),
            arrow,
            boxes,
            checked_boxes,
        )? {
            pairs_by_port::ArrowResolution::Pair(pair) => Some(pair),
            pairs_by_port::ArrowResolution::Fault {
                arrow,
                what,
                detail,
                port_pair,
            } => {
                self.fail(&what, &detail);
                let type_check = port_pair.map(|(out, inn)| ArrowTypeCheck {
                    proof: PortProofLevel::Fault,
                    detail: detail.clone(),
                    out_type: out.model.display_type,
                    in_type: inn.model.display_type,
                    convert: None,
                });
                wiring.insert(arrow, faulted(detail, type_check));
                None
            }
            pairs_by_port::ArrowResolution::OnePort {
                arrow,
                what,
                proof,
                detail,
                message_id,
            } => {
                if is_verified_proof(proof) {
                    self.pass(&what, &detail);
                }
                wiring.insert(
                    arrow,
                    ArrowWiring {
                        proof,
                        proof_detail: detail,
                        type_check: None,
                        message_id,
                    },
                );
                None
            }
        }
    }
}

fn faulted(detail: String, type_check: Option<ArrowTypeCheck>) -> ArrowWiring {
    ArrowWiring {
        proof: PortProofLevel::Fault,
        proof_detail: detail,
        type_check,
        message_id: None,
    }
}

fn id_text_of(map: &RawMap) -> String {
    js_string(map.get("id"))
}

fn is_picture(picture_ids: &[Option<&Raw>], id: &Raw) -> bool {
    picture_ids
        .iter()
        .any(|&known| same_value_zero(known, Some(id)))
}
