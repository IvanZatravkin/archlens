use indexmap::IndexMap;

use super::super::port::Checked;
use super::super::{text, truthy};
use super::{CheckedBox, Pair, id_text_of};
use archlens_report_model::contract_proof::worst_proof;
use archlens_report_model::doc::{NodeId, Raw, RawMap};
use archlens_report_model::js_raw::{js_string, strict_eq, unique};
use archlens_report_model::records::{FlowSide, PortProofLevel};

pub(super) enum ArrowResolution {
    Pair(Pair),
    Fault {
        arrow: NodeId,
        what: String,
        detail: String,
        port_pair: Option<(Checked, Checked)>,
    },
    OnePort {
        arrow: NodeId,
        what: String,
        proof: PortProofLevel,
        detail: String,
        message_id: Option<String>,
    },
}

struct CheckedEnds<'a> {
    from_box: &'a RawMap,
    to_box: &'a RawMap,
    from_port: Option<&'a Raw>,
    to_port: Option<&'a Raw>,
    out_port: Option<Checked>,
    in_port: Option<Checked>,
}

/// The arrows naming each `(box, is input, port)`.
pub(super) fn arrows_by_port<'a>(
    arrows: &[&'a RawMap],
) -> IndexMap<(String, bool, String), Vec<&'a RawMap>> {
    let mut out: IndexMap<(String, bool, String), Vec<&RawMap>> = IndexMap::new();
    for &arrow in arrows {
        for (end, port_key, input) in [("from", "fromPort", false), ("to", "toPort", true)] {
            let (Some(owner), Some(port)) = (arrow.get(end), arrow.get(port_key)) else {
                continue;
            };
            if truthy(Some(owner)) && truthy(Some(port)) {
                out.entry((js_string(Some(owner)), input, js_string(Some(port))))
                    .or_default()
                    .push(arrow);
            }
        }
    }
    out
}

pub(super) fn resolve_arrow(
    side: FlowSide,
    picture_id: &str,
    (picture_index, arrow_index): (usize, usize),
    arrow: &RawMap,
    boxes: &[&RawMap],
    checked_boxes: &IndexMap<NodeId, CheckedBox>,
) -> Option<ArrowResolution> {
    let ends = checked_ends(arrow, boxes, checked_boxes)?;
    let what = format!("{picture_id}/arrow {}", js_string(arrow.get("id")));
    let from_id = id_text_of(ends.from_box);
    let to_id = id_text_of(ends.to_box);
    if let Some(detail) = missing_port(&ends, &from_id, &to_id) {
        return Some(ArrowResolution::Fault {
            arrow: arrow.id,
            what,
            detail,
            port_pair: None,
        });
    }

    let message_id = match resolve_message(arrow, &ends.out_port, &ends.in_port) {
        Ok(message_id) => message_id,
        Err(detail) => {
            let port_pair = match (ends.out_port, ends.in_port) {
                (Some(out), Some(inn)) => Some((out, inn)),
                _ => None,
            };
            return Some(ArrowResolution::Fault {
                arrow: arrow.id,
                what,
                detail,
                port_pair,
            });
        }
    };

    match (ends.out_port, ends.in_port) {
        (Some(out_port), Some(in_port)) => Some(ArrowResolution::Pair(Pair {
            key: format!(
                "{picture_index}:{picture_id}\0{arrow_index}:{}",
                js_string(arrow.get("id"))
            ),
            side,
            what,
            arrow: arrow.id,
            convert: arrow
                .get("convert")
                .and_then(Raw::as_str)
                .map(archlens_core::js::js_trim)
                .unwrap_or_default()
                .to_string(),
            from_box: from_id,
            to_box: to_id,
            out_port,
            in_port,
            message_id,
        })),
        (out_port, in_port) => Some(one_port(
            arrow.id, what, from_id, to_id, out_port, in_port, message_id,
        )),
    }
}

fn checked_ends<'a>(
    arrow: &'a RawMap,
    boxes: &[&'a RawMap],
    checked_boxes: &IndexMap<NodeId, CheckedBox>,
) -> Option<CheckedEnds<'a>> {
    let (from_port, to_port) = (arrow.get("fromPort"), arrow.get("toPort"));
    if from_port.is_none() && to_port.is_none() {
        return None;
    }
    let end = |key: &str| {
        let id = arrow.get(key).filter(|id| id.truthy())?;
        super::by_id(boxes, Some(id))
    };
    let (from_box, to_box) = (end("from")?, end("to")?);
    let outputs = checked_boxes
        .get(&from_box.id)
        .map(|box_ports| box_ports.outputs.as_slice());
    let inputs = checked_boxes
        .get(&to_box.id)
        .map(|box_ports| box_ports.inputs.as_slice());
    Some(CheckedEnds {
        from_box,
        to_box,
        from_port,
        to_port,
        out_port: find_port(outputs, from_port),
        in_port: find_port(inputs, to_port),
    })
}

fn find_port(ports: Option<&[Checked]>, id: Option<&Raw>) -> Option<Checked> {
    let id = id?.as_str()?;
    ports?
        .iter()
        .find(|port| port.model.id == id)
        .map(|port| Checked {
            model: port.model.clone(),
            source: port.source.clone(),
            type_only: port.type_only,
        })
}

fn missing_port(ends: &CheckedEnds<'_>, from_id: &str, to_id: &str) -> Option<String> {
    if ends.from_port.is_some() && ends.out_port.is_none() {
        Some(format!(
            "fromPort \"{}\" does not exist on box \"{from_id}\" outputs",
            js_string(ends.from_port)
        ))
    } else if ends.to_port.is_some() && ends.in_port.is_none() {
        Some(format!(
            "toPort \"{}\" does not exist on box \"{to_id}\" inputs",
            js_string(ends.to_port)
        ))
    } else {
        None
    }
}

fn resolve_message(
    arrow: &RawMap,
    out_port: &Option<Checked>,
    in_port: &Option<Checked>,
) -> Result<Option<String>, String> {
    let port_message =
        |port: &Option<Checked>| port.as_ref().and_then(|port| port.model.message_id.clone());
    let authored = arrow.get("message");
    let (sent, received) = (port_message(out_port), port_message(in_port));
    let messages = unique(
        [authored, sent.as_ref(), received.as_ref()]
            .into_iter()
            .filter(Option::is_some),
    );
    if messages.len() <= 1 {
        return Ok(text(messages.first().copied().flatten()));
    }
    let contradicts = |other: &Option<Raw>| {
        authored.is_some() && other.is_some() && !strict_eq(authored, other.as_ref())
    };
    let detail = if contradicts(&sent) {
        format!(
            "arrow message \"{}\" contradicts output port message \"{}\"",
            js_string(authored),
            js_string(sent.as_ref())
        )
    } else if contradicts(&received) {
        format!(
            "arrow message \"{}\" contradicts input port message \"{}\"",
            js_string(authored),
            js_string(received.as_ref())
        )
    } else {
        format!(
            "output port message \"{}\" contradicts input port message \"{}\"",
            js_string(sent.as_ref()),
            js_string(received.as_ref())
        )
    };
    Err(detail)
}

fn one_port(
    arrow: NodeId,
    what: String,
    from_id: String,
    to_id: String,
    out_port: Option<Checked>,
    in_port: Option<Checked>,
    message_id: Option<String>,
) -> ArrowResolution {
    let ends = [(&out_port, &from_id), (&in_port, &to_id)];
    let proofs: Vec<PortProofLevel> = ends
        .iter()
        .filter_map(|(port, _)| port.as_ref().map(|port| port.model.proof))
        .collect();
    let combined = if proofs.is_empty() {
        PortProofLevel::Authored
    } else {
        worst_proof(&proofs)
    };
    let message_only = combined == PortProofLevel::VerifiedMessage;
    let proof = if message_only {
        PortProofLevel::NotChecked
    } else {
        combined
    };
    let summary = ends
        .iter()
        .filter_map(|(port, box_id)| {
            port.as_ref()
                .map(|port| format!("{box_id}.{}", port.model.id))
        })
        .collect::<Vec<_>>()
        .join(" -> ");
    let detail = if message_only {
        format!("message ID resolved but the opposite port is missing ({summary})")
    } else {
        format!("port wiring matched ({summary})")
    };
    ArrowResolution::OnePort {
        arrow,
        what,
        proof,
        detail,
        message_id,
    }
}
