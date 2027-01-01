//! The authored shape of one picture, and the anchors and markers of its boxes and arrows.

use super::keys::{Kind, iterate, lookup, prop};
use super::markers::Anchored;
use super::{CheckedElement, Checker};
use crate::anchor_visit::side_of;
use crate::contract_proof::normalize_port_id;
use crate::facts::Message;
use archlens_report_model::doc::{NodeId, Raw, RawMap, ReportFileError};
use archlens_report_model::js_raw::{js_string, optional_list, unreadable};
use archlens_report_model::records::FlowSide;

mod fields;

pub(super) struct MessageCheck {
    pub(super) message: Option<Message>,
    pub(super) errors: Vec<String>,
}

/// A side of a message against a lane's context: `===` of a string or `undefined`.
pub(super) fn same_context(message: Option<&str>, context: Option<&Raw>) -> bool {
    match (message, context) {
        (None, None) => true,
        (Some(message), Some(context)) => context.as_str() == Some(message),
        _ => false,
    }
}

/// `portList.some(p => normalizePortId(p) === port && p.message !== undefined)`.
fn port_names_message(owner: &Raw, list: &str, port: &Raw) -> Result<bool, ReportFileError> {
    let empty = RawMap::new(NodeId::MAX, []);
    let ports = optional_list(
        prop(owner, list),
        &format!("({} ?? [])", list_name(list)),
        "some",
    )?;
    for item in ports {
        if *item == Raw::Null {
            return Err(unreadable(Some(item), "id"));
        }
        let item = item.as_map().unwrap_or(&empty);
        let id = normalize_port_id(item)?;
        if port.as_str() == Some(&id) && item.contains_key("message") {
            return Ok(true);
        }
    }
    Ok(false)
}

fn list_name(list: &str) -> &'static str {
    if list == "outputs" {
        "A.outputs"
    } else {
        "B.inputs"
    }
}

impl<'a> Checker<'a> {
    pub(super) fn check_message_for_arrow(
        &self,
        id: &Raw,
        kind: Option<&Raw>,
        from: Option<&Raw>,
        to: Option<&Raw>,
        side: FlowSide,
    ) -> MessageCheck {
        let found = self
            .facts
            .side(side)
            .messages
            .iter()
            .find(|m| id.as_str() == Some(&m.alias));
        let id = js_string(Some(id));
        let Some(message) = found else {
            let side = side.as_str();
            return MessageCheck {
                message: None,
                errors: vec![format!("message {id} does not exist at {side}")],
            };
        };
        let mut errors = Vec::new();
        let kind_name = kind.and_then(Raw::as_str);
        if !matches!(kind_name, Some("message" | "transfer")) {
            errors.push(format!(
                "{} arrow cannot name message {id}",
                js_string(kind)
            ));
        } else if message.link.movement.contains("transfer") != (kind_name == Some("transfer")) {
            errors.push(format!(
                "arrow kind {} but the review's movement is {}",
                js_string(kind),
                message.link.movement
            ));
        }
        if !same_context(message.from.as_deref(), from) || !same_context(message.to.as_deref(), to)
        {
            let text =
                |context: &Option<String>| context.clone().unwrap_or_else(|| "undefined".into());
            errors.push(format!(
                "message {id} goes {} -> {}, arrow goes {} -> {}",
                text(&message.from),
                text(&message.to),
                js_string(from),
                js_string(to)
            ));
        }
        MessageCheck {
            message: Some(message.clone()),
            errors,
        }
    }

    pub(super) fn check_picture(&mut self, picture: &'a RawMap) -> Result<(), ReportFileError> {
        let id = js_string(picture.get("id"));
        let what = format!("picture {id}");
        self.keys_map(Kind::Picture, picture, &what);
        let authored_side = picture.get("side");
        let side_text = authored_side.and_then(Raw::as_str);
        self.captions_of_map(Kind::Picture, picture, side_text, &what);
        let Some(side) = side_of(authored_side) else {
            self.failed(&what, "side must be base or head");
            return Ok(());
        };
        self.check_picture_fields(picture, &what);
        let boxes = optional_list(picture.get("boxes"), "(pic.boxes ?? [])", "map")?;
        let arrows = optional_list(picture.get("arrows"), "(pic.arrows ?? [])", "map")?;
        let by_id: Vec<(Option<&Raw>, &Raw)> = boxes.iter().map(|b| (prop(b, "id"), b)).collect();
        let elements = boxes
            .iter()
            .map(|b| (false, b))
            .chain(arrows.iter().map(|a| (true, a)));
        let empty = RawMap::new(NodeId::MAX, []);
        let mut seen: Vec<(Option<&Raw>, ())> = Vec::new();
        let mut seen_box_text = indexmap::IndexSet::new();
        for (arrow, authored) in elements {
            let element = authored.as_map().unwrap_or(&empty);
            let element_id = element.get("id");
            let kind = if arrow { "arrow" } else { "box" };
            let text_id = js_string(element_id);
            let what = format!("{id}/{kind} {text_id}");
            if lookup(&seen, element_id).is_some() {
                let message = format!("duplicate id {text_id} in picture {id}");
                self.failed(&what, message);
            } else if !arrow && !seen_box_text.insert(text_id.clone()) {
                let message = format!(
                    "duplicate id {text_id} in picture {id} (distinct values share the same text id)"
                );
                self.failed(&what, message);
                self.colliding_box_ids
                    .entry(picture.id)
                    .or_default()
                    .insert(text_id);
            }
            seen.push((element_id, ()));
            let keys = if arrow { Kind::Arrow } else { Kind::Box };
            self.keys(keys, Some(authored), &what);
            self.captions_of(keys, Some(authored), Some(side.as_str()), &what);
            let Some(mut anchors) = iterate(element.get("anchors")) else {
                return Err(ReportFileError("(el.anchors ?? []) is not iterable".into()));
            };
            let mut message = None;
            if arrow {
                let end = |key| {
                    lookup(&by_id, element.get(key))
                        .copied()
                        .filter(|b| b.truthy())
                };
                let (Some(from), Some(to)) = (end("from"), end("to")) else {
                    self.failed(&what, format!("from/to must name boxes of picture {id}"));
                    continue;
                };
                self.check_arrow_fields(element, &what);
                let from_context = self.lane_context(prop(from, "lane"));
                let to_context = self.lane_context(prop(to, "lane"));
                let kind = element.get("kind");
                if let Some(named) = element.get("message").filter(|m| m.truthy()) {
                    let checked =
                        self.check_message_for_arrow(named, kind, from_context, to_context, side);
                    for error in checked.errors {
                        self.failed(&what, error);
                    }
                    message = checked.message;
                    if let Some(message) = &message {
                        for end in [&message.send, &message.receive].into_iter().flatten() {
                            anchors.push(Raw::Map(RawMap::new(
                                NodeId::MAX,
                                [
                                    ("at".to_string(), Raw::Str(side.as_str().to_string())),
                                    ("file".to_string(), Raw::Str(end.file.clone())),
                                    ("lines".to_string(), Raw::Str(end.line.to_string())),
                                ],
                            )));
                        }
                    }
                } else if matches!(kind.and_then(Raw::as_str), Some("message" | "transfer")) {
                    let out = match element.get("fromPort") {
                        Some(port) => port_names_message(from, "outputs", port)?,
                        None => false,
                    };
                    let into = match element.get("toPort") {
                        Some(port) => port_names_message(to, "inputs", port)?,
                        None => false,
                    };
                    if !out && !into {
                        self.warned(
                            &what,
                            "names no message; the review did not confirm this channel",
                        );
                    }
                }
            } else if !self.check_box_fields(element, side, &what)? {
                continue;
            }
            let Some(valid) = self.resolve_picture_anchors(arrow, element, anchors, &what) else {
                continue;
            };
            let plain: Vec<_> = valid.iter().map(|a| a.r.clone()).collect();
            for anchor in &plain {
                self.cover(anchor);
            }
            self.elements.insert(
                element.id,
                CheckedElement {
                    anchors: plain,
                    message,
                },
            );
            self.check_picture_anchor_markers(arrow, element, side, &what, &valid, &by_id);
        }
        Ok(())
    }

    fn resolve_picture_anchors(
        &mut self,
        arrow: bool,
        element: &RawMap,
        anchors: Vec<Raw>,
        what: &str,
    ) -> Option<Vec<Anchored>> {
        let port_wired =
            arrow && (element.contains_key("fromPort") || element.contains_key("toPort"));
        if anchors.is_empty() && !port_wired {
            self.failed(
                what,
                "unanchored: needs anchors (or, for arrows, a message)",
            );
            return None;
        }
        let resolved: Vec<Option<Anchored>> = anchors
            .iter()
            .enumerate()
            .map(|(i, anchor)| {
                let label = format!("{what} anchor {}", i + 1);
                self.resolve(Some(anchor), &label).map(|r| Anchored {
                    r,
                    query: self.last_query.take(),
                })
            })
            .collect();
        let valid: Vec<Anchored> = resolved.iter().flatten().cloned().collect();
        let plain: Vec<_> = valid.iter().map(|a| a.r.clone()).collect();
        self.element_anchors.insert(element.id, plain);
        if valid.len() != resolved.len() {
            None
        } else {
            Some(valid)
        }
    }

    fn check_picture_anchor_markers(
        &mut self,
        arrow: bool,
        element: &RawMap,
        side: FlowSide,
        what: &str,
        valid: &[Anchored],
        by_id: &[(Option<&Raw>, &Raw)],
    ) {
        let plain: Vec<_> = valid.iter().map(|a| a.r.clone()).collect();
        let off_side = !plain.is_empty() && !plain.iter().any(|r| r.side == side);
        if off_side {
            let side = side.as_str();
            self.failed(
                what,
                format!("no anchor at the picture's revision ({side})"),
            );
        }
        if !arrow
            && let Some(context) = self
                .lane_context(element.get("lane"))
                .filter(|c| c.truthy())
        {
            for r in plain.iter().filter(|r| r.side == side) {
                if !self.reached(r, context.as_str()) {
                    let message = format!(
                        "{} is not reached by context {} at {}",
                        r.file,
                        js_string(Some(context)),
                        r.side.as_str()
                    );
                    self.failed(what, message);
                }
            }
        }
        let channel = arrow && element.get("kind").and_then(Raw::as_str) == Some("channel");
        let marker_what = if channel {
            format!("{what} marker")
        } else {
            what.to_string()
        };
        self.check_marker(arrow, element, valid, &marker_what, by_id);
    }
}
