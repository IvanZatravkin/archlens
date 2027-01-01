use std::collections::HashMap;

use crate::picture_route::CrossedGap;

use super::columns::ColumnPlan;
use super::gaps::GapPlan;
use super::geometry::{LaneGeometry, Rect};
use super::gutters::GutterPlan;
use super::ports::PAD;
use super::sizing::{PreparedLayout, empty_text};
use super::stack::StackPlan;

mod channels;

pub(super) struct FramePlan {
    pub(super) frames: Vec<Rect>,
    pub(super) routes: HashMap<String, Vec<CrossedGap>>,
    pub(super) empty_frames: HashMap<usize, Rect>,
    pub(super) lanes: Vec<LaneGeometry>,
}

fn initial_frames(
    prepared: &PreparedLayout<'_>,
    gutters: &GutterPlan,
    columns: &ColumnPlan,
    stacks: &StackPlan,
) -> (f64, Vec<Vec<usize>>, Vec<Rect>) {
    let top = columns.header_h + PAD;
    let lane_count = prepared.active_lanes.len();
    let mut lane_boxes: Vec<Vec<usize>> = vec![Vec::new(); lane_count];
    for (index, placed) in prepared.sizing.boxes.iter().enumerate() {
        lane_boxes[placed.lane].push(index);
    }
    let mut frames = vec![Rect::default(); prepared.sizing.boxes.len()];
    for (lane, column) in lane_boxes.iter().enumerate() {
        let mut y = top;
        for (row, &box_index) in column.iter().enumerate() {
            let height = gutters.height_of(prepared, box_index);
            frames[box_index] = Rect {
                x: columns.box_x[lane],
                y,
                w: prepared.sizing.boxes[box_index].box_w,
                h: height,
            };
            if row + 1 < column.len() {
                y += height
                    + super::ports::NODE_GAP.max(
                        stacks
                            .gap_need
                            .get(&(box_index as isize))
                            .copied()
                            .unwrap_or(0.0),
                    );
            }
        }
    }
    (top, lane_boxes, frames)
}

fn empty_frames(
    prepared: &PreparedLayout<'_>,
    columns: &ColumnPlan,
    top: f64,
    empty_crossings: &HashMap<usize, Vec<f64>>,
) -> HashMap<usize, Rect> {
    let mut result = HashMap::new();
    for &lane in &prepared.empty_lanes {
        let height = (empty_text(prepared, lane).len() as f64 * super::sizing::caption_line()
            + 2.0 * PAD)
            .max(60.0);
        let crossing = empty_crossings.get(&lane).map_or(&[][..], Vec::as_slice);
        let mut y = top;
        while let Some(&conflict) = crossing
            .iter()
            .find(|&&wire_y| y < wire_y + 16.0 && y + height > wire_y - 16.0)
        {
            y = conflict + 16.0;
        }
        result.insert(
            lane,
            Rect {
                x: columns.box_x[lane],
                y,
                w: prepared.lane_box_w[lane],
                h: height,
            },
        );
    }
    result
}

fn lane_geometries(
    prepared: &PreparedLayout<'_>,
    columns: &ColumnPlan,
    lane_boxes: &[Vec<usize>],
    frames: &[Rect],
    empty_frames: &HashMap<usize, Rect>,
    top_constraint: &HashMap<usize, String>,
) -> Vec<LaneGeometry> {
    prepared
        .active_lanes
        .iter()
        .enumerate()
        .map(|(index, lane)| {
            let (x, width) = (columns.lane_x[index], columns.lane_w[index]);
            let bottom = if lane_boxes[index].is_empty() {
                empty_frames[&index].y + empty_frames[&index].h
            } else {
                lane_boxes[index]
                    .iter()
                    .fold(f64::NEG_INFINITY, |max, &box_index| {
                        max.max(frames[box_index].y + frames[box_index].h)
                    })
            };
            LaneGeometry {
                lane: (*lane).clone(),
                frame: Rect {
                    x,
                    y: 0.0,
                    w: width,
                    h: (bottom + PAD).max(columns.header_h + 2.0 * PAD),
                },
                header: Rect {
                    x: x + 1.0,
                    y: 1.0,
                    w: width - 2.0,
                    h: columns.header_h - 2.0,
                },
                lines: columns.lane_headers[index]
                    .0
                    .iter()
                    .map(|line| super::geometry::TextLine {
                        x: x + PAD,
                        y: line.y + PAD,
                        ..line.clone()
                    })
                    .collect(),
                top_wire_constraint: top_constraint
                    .get(&index)
                    .filter(|id| !id.is_empty())
                    .cloned(),
            }
        })
        .collect()
}

pub(super) fn plan_frames(
    prepared: &PreparedLayout<'_>,
    gutters: &GutterPlan,
    gaps: &GapPlan,
    columns: &ColumnPlan,
    stacks: &StackPlan,
) -> FramePlan {
    let (top, lane_boxes, mut frames) = initial_frames(prepared, gutters, columns, stacks);
    let channel = channels::plan_channels(
        prepared,
        top,
        &lane_boxes,
        &mut frames,
        columns,
        gaps,
        stacks,
    );
    let empty_frames = empty_frames(prepared, columns, top, &channel.empty_crossings);
    let lanes = lane_geometries(
        prepared,
        columns,
        &lane_boxes,
        &frames,
        &empty_frames,
        &channel.top_constraint,
    );
    FramePlan {
        frames,
        routes: channel.routes,
        empty_frames,
        lanes,
    }
}
