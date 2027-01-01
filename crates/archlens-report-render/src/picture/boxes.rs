use std::collections::HashMap;

use crate::picture_route::RouteSegment;

use super::frames::FramePlan;
use super::geometry::{
    BoxGeometry, LabelledRect, Point, Rect, TextClass, TextLine, ZoomLinkGeometry,
};
use super::labels::hit_rect;
use super::ports::{PAD, PORT_TOP_PAD, badge_width, box_text, has_explicit_ports};
use super::rows::build_port_rows as geometry_port_rows;
use super::sizing::{PreparedLayout, empty_text};
use super::wrap::{TextBlock, stack};

pub(super) struct BoxPlan {
    pub(super) box_geometry: Vec<BoxGeometry>,
    pins: HashMap<String, Point>,
    pub(super) empty: Vec<TextLine>,
    pub(super) placed_rects: Vec<Rect>,
    pub(super) lane_borders: Vec<RouteSegment>,
}

impl BoxPlan {
    pub(super) fn out_pin(&self, box_index: usize, port: &Option<String>) -> Option<Point> {
        let id = port.as_deref().filter(|id| !id.is_empty())?;
        let element_id = &self.box_geometry[box_index].element.id;
        self.pins.get(&format!("{element_id}:output:{id}")).copied()
    }

    pub(super) fn in_pin(&self, box_index: usize, port: &Option<String>) -> Option<Point> {
        let id = port.as_deref().filter(|id| !id.is_empty())?;
        let element_id = &self.box_geometry[box_index].element.id;
        self.pins.get(&format!("{element_id}:input:{id}")).copied()
    }

    pub(super) fn frame_of(
        &self,
        prepared: &PreparedLayout<'_>,
        frames: &FramePlan,
        box_index: usize,
    ) -> Rect {
        frames.frames[prepared.index[prepared.sizing.boxes[box_index].element.id.as_str()]]
    }
}

fn build_box_geometries(
    prepared: &PreparedLayout<'_>,
    frames: &FramePlan,
) -> (Vec<BoxGeometry>, HashMap<String, Point>) {
    let mut pins: HashMap<String, Point> = HashMap::new();
    let box_geometry: Vec<BoxGeometry> = prepared
        .sizing
        .boxes
        .iter()
        .map(|placed| {
            let element = placed.element;
            let frame = frames.frames[prepared.index[element.id.as_str()]];
            let header_y = frame.y + PAD + placed.header_offset;
            let (lines, height) = stack(&box_text(element, placed.box_w), frame.x + PAD, header_y);
            let badge = element.marker.map(|marker| {
                let width = badge_width(marker.as_str());
                LabelledRect {
                    rect: Rect {
                        x: frame.x + frame.w - width - 8.0,
                        y: frame.y - 8.0,
                        w: width,
                        h: 16.0,
                    },
                    text: marker.as_str().to_string(),
                }
            });
            let zoom_link = element
                .zoom
                .as_deref()
                .filter(|target| !target.is_empty())
                .map(|target| ZoomLinkGeometry {
                    text: "zoom ↗".to_string(),
                    target_id: target.to_string(),
                    x: frame.x + frame.w - PAD,
                    y: header_y + f64::from(super::geometry::picture_font(TextClass::Badge).size),
                    w: super::wrap::advance(TextClass::Badge, "zoom ↗"),
                });
            let rows = has_explicit_ports(element).then(|| {
                geometry_port_rows(
                    element,
                    frame,
                    header_y + height + PORT_TOP_PAD,
                    &prepared.sizing.types,
                    prepared.sizing.target_port_box_w,
                )
            });
            for row in rows.iter().flatten() {
                let direction = row.port.direction.as_str();
                pins.insert(
                    format!("{}:{direction}:{}", element.id, row.port.id),
                    row.pin,
                );
            }
            BoxGeometry {
                element: element.clone(),
                frame,
                lines,
                badge,
                ports: rows,
                zoom_link,
            }
        })
        .collect();
    (box_geometry, pins)
}

fn empty_lines(prepared: &PreparedLayout<'_>, frames: &FramePlan) -> Vec<TextLine> {
    prepared
        .empty_lanes
        .iter()
        .flat_map(|&index| {
            let lane = frames.lanes[index].frame;
            let slot = frames.empty_frames[&index];
            let text = empty_text(prepared, index);
            let block = text.len() as f64 * super::sizing::caption_line();
            let blocks: Vec<TextBlock> = text
                .into_iter()
                .map(|text| {
                    (
                        TextClass::Caption,
                        text,
                        prepared.lane_box_w[index] - 2.0 * PAD,
                    )
                })
                .collect();
            stack(&blocks, 0.0, slot.y + (slot.h - block) / 2.0)
                .0
                .into_iter()
                .map(move |line| TextLine {
                    x: lane.x + (lane.w - line.w) / 2.0,
                    ..line
                })
        })
        .collect()
}

fn initial_obstacles(
    boxes: &[BoxGeometry],
    lanes: &[super::geometry::LaneGeometry],
    empty: &[TextLine],
) -> Vec<Rect> {
    let mut placed_rects: Vec<Rect> = boxes
        .iter()
        .map(|box_geometry| box_geometry.frame)
        .collect();
    placed_rects.extend(
        boxes
            .iter()
            .filter_map(|box_geometry| box_geometry.badge.as_ref().map(|badge| badge.rect)),
    );
    placed_rects.extend(lanes.iter().map(|lane| lane.header));
    // The empty caption is placed before the wire labels, so they stay clear of it.
    placed_rects.extend(empty.iter().map(hit_rect));
    placed_rects
}

fn lane_borders(lanes: &[super::geometry::LaneGeometry]) -> Vec<RouteSegment> {
    lanes
        .iter()
        .flat_map(|lane| {
            let frame = lane.frame;
            let top_left = Point {
                x: frame.x,
                y: frame.y,
            };
            let top_right = Point {
                x: frame.x + frame.w,
                y: frame.y,
            };
            let bottom_right = Point {
                x: frame.x + frame.w,
                y: frame.y + frame.h,
            };
            let bottom_left = Point {
                x: frame.x,
                y: frame.y + frame.h,
            };
            [
                (top_left, top_right),
                (top_right, bottom_right),
                (bottom_right, bottom_left),
                (bottom_left, top_left),
            ]
        })
        .collect()
}

pub(super) fn build_boxes(prepared: &PreparedLayout<'_>, frames: &FramePlan) -> BoxPlan {
    let (box_geometry, pins) = build_box_geometries(prepared, frames);
    let empty = empty_lines(prepared, frames);
    let placed_rects = initial_obstacles(&box_geometry, &frames.lanes, &empty);
    let lane_borders = lane_borders(&frames.lanes);
    BoxPlan {
        box_geometry,
        pins,
        empty,
        placed_rects,
        lane_borders,
    }
}
