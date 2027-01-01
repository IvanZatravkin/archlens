use archlens_core::js;

use super::super::Checker;
use super::super::keys::{Kind, lookup};
use crate::contract_proof::normalize_port_id;
use archlens_report_model::doc::{Raw, RawMap, ReportFileError};
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::FlowSide;

const ARROW_KINDS: [&str; 7] = [
    "call", "return", "message", "transfer", "gpu", "render", "channel",
];

impl<'a> Checker<'a> {
    pub(super) fn check_picture_fields(&mut self, picture: &RawMap, what: &str) {
        if let Some(level) = picture.get("level")
            && !matches!(level.as_str(), Some("overview" | "detail"))
        {
            let message = format!(
                "level must be overview or detail (got {})",
                js_string(Some(level))
            );
            self.failed(what, message);
        }
        if let Some(bundle) = picture.get("bundle")
            && bundle.as_bool().is_none()
            && bundle.as_str() != Some("auto")
        {
            self.failed(what, "bundle must be boolean or \"auto\"");
        }
        if let Some(overview) = picture.get("overview") {
            self.check_picture_link(overview, "overview", "overview", what);
        }
        if picture.get("empty").is_some_and(|e| e.as_str().is_none()) {
            self.failed(
                what,
                "empty must be one caption; use laneEmpty: { <lane id>: caption } for a single lane",
            );
        }
        match picture.get("laneEmpty") {
            None | Some(Raw::Null) => {}
            Some(Raw::Map(captions)) => {
                for (lane, text) in captions.iter() {
                    let id = Raw::Str(lane.to_string());
                    if lookup(&self.lanes, Some(&id)).is_none() {
                        let message =
                            format!("laneEmpty names lane \"{lane}\", which is not declared");
                        self.failed(what, message);
                    }
                    if text.as_str().is_none() {
                        self.failed(what, format!("laneEmpty.{lane} must be one caption"));
                    }
                }
            }
            Some(_) => self.failed(what, "laneEmpty must map lane ids to captions"),
        }
    }

    /// `overview` of a picture and `zoom` of a box name a picture of the given level.
    fn check_picture_link(&mut self, value: &Raw, field: &str, level: &str, what: &str) {
        let Some(id) = value.as_str().filter(|id| !js::js_trim(id).is_empty()) else {
            self.failed(what, format!("{field} must be a picture id"));
            return;
        };
        let target = lookup(&self.pictures_by_id, Some(value));
        if target.is_some_and(|p| p.get("level").and_then(Raw::as_str) != Some(level)) {
            let message =
                format!("{field} \"{id}\" must reference a picture with level \"{level}\"");
            self.failed(what, message);
        }
    }

    pub(super) fn check_arrow_fields(&mut self, arrow: &RawMap, what: &str) {
        let kind = arrow.get("kind");
        let kind_name = kind.and_then(Raw::as_str);
        if !kind_name.is_some_and(|k| ARROW_KINDS.contains(&k)) {
            self.failed(
                what,
                format!("kind must be one of {}", ARROW_KINDS.join(", ")),
            );
        }
        let channel = arrow.get("channel");
        if kind_name == Some("channel") && !channel.is_some_and(Raw::truthy) {
            self.failed(what, "channel arrow requires channel id");
        }
        if let Some(channel) = channel {
            if kind_name != Some("channel") {
                self.failed(what, "only channel arrows may name a channel id");
            }
            if arrow.contains_key("message") {
                self.failed(what, "channel arrows cannot also name a message id");
            }
            let declared = self
                .options
                .is_some_and(|o| o.channels.iter().any(|c| channel.as_str() == Some(&c.id)));
            if !declared {
                let message = format!(
                    "channel {} is not declared in --config",
                    js_string(Some(channel))
                );
                self.failed(what, message);
            }
        }
        let text = |key: &str| arrow.get(key).is_some_and(|v| v.as_str().is_none());
        if text("fromPort") {
            self.failed(what, "fromPort must be a port id string");
        }
        if text("toPort") {
            self.failed(what, "toPort must be a port id string");
        }
        if text("group") {
            self.failed(what, "group must be a string");
        }
        match arrow.get("backward") {
            Some(Raw::Bool(true)) if kind_name == Some("return") => self.failed(
                what,
                "return arrows draw as wires and cannot set backward: true",
            ),
            None | Some(Raw::Bool(_)) => {}
            Some(_) => self.failed(what, "backward must be a boolean"),
        }
        if text("convert") {
            self.failed(what, "convert must be a string");
        }
    }

    /// `false` when the box is skipped altogether.
    pub(super) fn check_box_fields(
        &mut self,
        element: &RawMap,
        side: FlowSide,
        what: &str,
    ) -> Result<bool, ReportFileError> {
        let lane = element.get("lane");
        if lookup(&self.lanes, lane).is_none() {
            self.failed(
                what,
                format!("lane \"{}\" is not declared", js_string(lane)),
            );
            return Ok(false);
        }
        if let Some(row) = element.get("row")
            && !row.as_num().is_some_and(|n| n.fract() == 0.0 && n >= 0.0)
        {
            self.failed(what, "row must be a non-negative integer");
            return Ok(false);
        }
        if let Some(zoom) = element.get("zoom") {
            self.check_picture_link(zoom, "zoom", "detail", what);
        }
        for direction in ["inputs", "outputs"] {
            let Some(ports) = element.get(direction) else {
                continue;
            };
            let Some(ports) = ports.as_list() else {
                self.failed(what, format!("{direction} must be an array"));
                continue;
            };
            for (index, authored) in ports.items.iter().enumerate() {
                let Some(port) = authored.as_map() else {
                    let at = format!("{what}.{direction}[{index}]");
                    self.failed(&at, "port must be a mapping");
                    continue;
                };
                let named = port
                    .get("name")
                    .and_then(Raw::as_str)
                    .is_some_and(|n| !js::js_trim(n).is_empty());
                let label = if named {
                    normalize_port_id(port)?
                } else {
                    index.to_string()
                };
                let at = format!("{what}.{direction}[{label}]");
                self.keys(Kind::Port, Some(authored), &at);
                self.captions_of(Kind::Port, Some(authored), Some(side.as_str()), &at);
                if port.get("anchors").is_some_and(|a| a.as_list().is_none()) {
                    self.failed(&at, "anchors must be an array");
                }
            }
        }
        Ok(true)
    }
}
