use std::collections::HashMap;

use crate::picture_route::PortFace;
use archlens_report_model::records::{
    PortBundleSummary, PortDirection, PortModel, ReportElement, ReportLane, ReportPicture,
};

use super::geometry::{Point, Rect, picture_font};
use super::ports::{
    PAD, PORT_GAP, PORT_ROW_GAP, PORT_ROW_H, PORT_TOP_PAD, TypeDefs, find_box_port,
    has_explicit_ports, plan_port_row, port_block_height, ports,
};
use super::wrap::{LINE, wrap};

pub(super) struct Placed<'a> {
    pub(super) element: &'a ReportElement,
    pub(super) lane: usize,
    pub(super) box_w: f64,
    pub(super) text_height: f64,
    pub(super) header_offset: f64,
}

pub(super) struct BundleGroup<'a> {
    pub(super) summary: PortBundleSummary,
    pub(super) arrows: Vec<&'a ReportElement>,
    pub(super) from: usize,
    pub(super) to: usize,
    pub(super) src_side: PortFace,
    pub(super) dst_side: PortFace,
    pub(super) src_port_id: String,
    pub(super) dst_port_id: String,
}

impl<'a> BundleGroup<'a> {
    pub(super) fn mid_arrow(&self) -> &'a ReportElement {
        self.arrows[self.arrows.len() / 2]
    }
}

/// An arrow with the positions of its two boxes.
#[derive(Clone, Copy)]
pub(super) struct Link<'a> {
    pub(super) arrow: &'a ReportElement,
    pub(super) from: usize,
    pub(super) to: usize,
}

/// What sizing and placing a box depends on.
pub(super) struct Sizing<'a> {
    pub(super) boxes: Vec<Placed<'a>>,
    pub(super) types: TypeDefs<'a>,
    pub(super) target_port_box_w: f64,
    pub(super) cross: Vec<Link<'a>>,
    pub(super) cross_bundles: Vec<BundleGroup<'a>>,
}

impl<'a> Sizing<'a> {
    /// Whether a wire between the two boxes leaves to the right.
    pub(super) fn goes_right(&self, from: usize, to: usize) -> bool {
        self.boxes[to].lane > self.boxes[from].lane
    }

    pub(super) fn cross_sides(&self, link: Link<'_>) -> (PortFace, PortFace) {
        let right = self.goes_right(link.from, link.to);
        let from = self.boxes[link.from].element;
        let to = self.boxes[link.to].element;
        let src = if find_box_port(from, PortDirection::Output, &link.arrow.from_port).is_some()
            || right
        {
            PortFace::East
        } else {
            PortFace::West
        };
        let dst = if find_box_port(to, PortDirection::Input, &link.arrow.to_port).is_some() || right
        {
            PortFace::West
        } else {
            PortFace::East
        };
        (src, dst)
    }

    pub(super) fn cross_src_port(&self, link: Link<'_>) -> String {
        let from = self.boxes[link.from].element;
        match find_box_port(from, PortDirection::Output, &link.arrow.from_port) {
            Some(p) => format!("port:{}:out:{}", from.id, p.id),
            None => format!("{}:s", link.arrow.id),
        }
    }

    pub(super) fn cross_dst_port(&self, link: Link<'_>) -> String {
        let to = self.boxes[link.to].element;
        match find_box_port(to, PortDirection::Input, &link.arrow.to_port) {
            Some(p) => format!("port:{}:in:{}", to.id, p.id),
            None => format!("{}:t", link.arrow.id),
        }
    }

    /// Cross-lane ends that no authored port carries: each anchors on its box side, as its own
    /// port.
    pub(super) fn unaddressed_ends(&self, element: &ReportElement) -> Vec<(String, PortFace)> {
        let mut ends = Vec::new();
        for &link in &self.cross {
            let (a, id) = (link.arrow, Some(element.id.as_str()));
            let right = self.goes_right(link.from, link.to);
            if a.from.as_deref() == id
                && find_box_port(element, PortDirection::Output, &a.from_port).is_none()
            {
                let side = if right {
                    PortFace::East
                } else {
                    PortFace::West
                };
                ends.push((format!("{}:s", a.id), side));
            }
            if a.to.as_deref() == id
                && find_box_port(element, PortDirection::Input, &a.to_port).is_none()
            {
                let side = if right {
                    PortFace::West
                } else {
                    PortFace::East
                };
                ends.push((format!("{}:t", a.id), side));
            }
        }
        for bg in &self.cross_bundles {
            if bg.summary.from.as_ref() == Some(&element.id)
                && bg.src_port_id == format!("bundle:{}:s", bg.summary.id)
            {
                ends.push((bg.src_port_id.clone(), bg.src_side));
            }
            if bg.summary.to.as_ref() == Some(&element.id)
                && bg.dst_port_id == format!("bundle:{}:t", bg.summary.id)
            {
                ends.push((bg.dst_port_id.clone(), bg.dst_side));
            }
        }
        ends
    }

    /// Each explicit port's pin y relative to its box top, from the rows `build_port_rows` stacks.
    pub(super) fn pin_offset(&self, b: usize, port: &PortModel) -> f64 {
        let placed = &self.boxes[b];
        let mut row_y = PAD + placed.text_height + PORT_TOP_PAD;
        for p in ports(placed.element) {
            if std::ptr::eq(p, port) {
                break;
            }
            row_y += plan_port_row(p, &self.types, self.target_port_box_w).row_h + PORT_ROW_GAP;
        }
        row_y + PORT_ROW_H / 2.0
    }

    /// The box height without its unaddressed anchors.
    pub(super) fn content_height(&self, b: usize) -> f64 {
        let placed = &self.boxes[b];
        PAD + placed.text_height
            + port_block_height(placed.element, &self.types, self.target_port_box_w)
    }

    pub(super) fn height_of(&self, b: usize, side_count: usize) -> f64 {
        let element = self.boxes[b].element;
        let content = self.content_height(b) + PAD;
        if has_explicit_ports(element) {
            return content + self.unaddressed_ends(element).len() as f64 * PORT_GAP;
        }
        content.max((side_count + 1) as f64 * PORT_GAP)
    }

    pub(super) fn elk_ports(&self, b: usize) -> Vec<serde_json::Value> {
        let placed = &self.boxes[b];
        let element = placed.element;
        let explicit = has_explicit_ports(element);
        let side_name = |side| match side {
            PortFace::East => "EAST",
            PortFace::West => "WEST",
        };
        let mut result = Vec::new();
        if explicit {
            for port in &element.inputs {
                result.push(serde_json::json!({
                    "id": format!("port:{}:in:{}", element.id, port.id),
                    "x": 0,
                    "y": self.pin_offset(b, port),
                    "layoutOptions": { "elk.port.side": "WEST" },
                }));
            }
            for port in &element.outputs {
                result.push(serde_json::json!({
                    "id": format!("port:{}:out:{}", element.id, port.id),
                    "x": placed.box_w,
                    "y": self.pin_offset(b, port),
                    "layoutOptions": { "elk.port.side": "EAST" },
                }));
            }
        }
        for (index, (id, side)) in self.unaddressed_ends(element).into_iter().enumerate() {
            let mut port = serde_json::json!({
                "id": id,
                "layoutOptions": { "elk.port.side": side_name(side) },
            });
            if explicit {
                port["x"] = serde_json::json!(if side == PortFace::East {
                    placed.box_w
                } else {
                    0.0
                });
                port["y"] = serde_json::json!(
                    self.content_height(b) + PORT_GAP / 2.0 + index as f64 * PORT_GAP
                );
            }
            result.push(port);
        }
        result
    }

    pub(super) fn resolve_port_pos(
        &self,
        frames: &[Rect],
        elk_ports: &HashMap<String, f64>,
        b: usize,
        port_id: &str,
        explicit: Option<&PortModel>,
        side: PortFace,
    ) -> Point {
        let f = frames[b];
        let x = match side {
            PortFace::East => f.x + f.w,
            PortFace::West => f.x,
        };
        if let Some(port) = explicit {
            return Point {
                x,
                y: f.y + self.pin_offset(b, port),
            };
        }
        let element = self.boxes[b].element;
        if has_explicit_ports(element) {
            let index = self
                .unaddressed_ends(element)
                .iter()
                .position(|(id, _)| id == port_id)
                .expect("ELK graph contains every unaddressed port");
            return Point {
                x,
                y: f.y + self.content_height(b) + PORT_GAP / 2.0 + index as f64 * PORT_GAP,
            };
        }
        Point {
            x,
            y: f.y + elk_ports[port_id],
        }
    }
}

pub(super) struct PreparedLayout<'a> {
    pub(super) picture: &'a ReportPicture,
    pub(super) active_lanes: Vec<&'a ReportLane>,
    pub(super) lane_box_w: Vec<f64>,
    pub(super) sizing: Sizing<'a>,
    pub(super) calls: Vec<Link<'a>>,
    pub(super) call_bundles: Vec<BundleGroup<'a>>,
    pub(super) empty_lanes: Vec<usize>,
    pub(super) index: HashMap<&'a str, usize>,
}

pub(super) fn has_port(prepared: &PreparedLayout<'_>, link: Link<'_>) -> bool {
    let boxes = &prepared.sizing.boxes;
    find_box_port(
        boxes[link.from].element,
        PortDirection::Output,
        &link.arrow.from_port,
    )
    .is_some()
        || find_box_port(
            boxes[link.to].element,
            PortDirection::Input,
            &link.arrow.to_port,
        )
        .is_some()
}

pub(super) fn ends_on_input(prepared: &PreparedLayout<'_>, bundle: &BundleGroup<'_>) -> bool {
    find_box_port(
        prepared.sizing.boxes[bundle.to].element,
        PortDirection::Input,
        &bundle.arrows[0].to_port,
    )
    .is_some()
}

pub(super) fn empty_text(prepared: &PreparedLayout<'_>, lane: usize) -> Vec<String> {
    let lane_text = prepared
        .picture
        .lane_empty
        .as_ref()
        .and_then(|empty| empty.get(&prepared.active_lanes[lane].id))
        .or(prepared.picture.empty.as_ref());
    match lane_text.filter(|text| !text.is_empty()) {
        Some(text) => wrap(
            text,
            super::geometry::TextClass::Caption,
            prepared.lane_box_w[lane] - 2.0 * super::ports::PAD,
        ),
        None => Vec::new(),
    }
}

pub(super) fn caption_line() -> f64 {
    f64::from(picture_font(super::geometry::TextClass::Caption).size) * LINE
}
