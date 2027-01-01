use std::collections::HashMap;

use crate::picture_route::{CrossedGap, PortFace};
use archlens_report_model::records::{PortDirection, PortModel};

use super::super::columns::ColumnPlan;
use super::super::gaps::GapPlan;
use super::super::geometry::Rect;
use super::super::sizing::PreparedLayout;
use super::super::stack::StackPlan;

struct CrossTask {
    id: String,
    y_pref: f64,
    crossed: Vec<usize>,
    slots: HashMap<usize, isize>,
}

struct TaskRoute<'a> {
    id: &'a str,
    from: usize,
    to: usize,
    src_id: &'a str,
    dst_id: &'a str,
    src_port: Option<&'a PortModel>,
    dst_port: Option<&'a PortModel>,
    src_side: PortFace,
    dst_side: PortFace,
}

pub(super) struct ChannelPlan {
    pub(super) routes: HashMap<String, Vec<CrossedGap>>,
    pub(super) empty_crossings: HashMap<usize, Vec<f64>>,
    pub(super) top_constraint: HashMap<usize, String>,
}

struct ChannelCoordinates {
    channel_y: HashMap<String, Vec<f64>>,
    empty_y: HashMap<(String, usize), f64>,
    empty_crossings: HashMap<usize, Vec<f64>>,
}

fn crossed_lanes(
    prepared: &PreparedLayout<'_>,
    from: usize,
    to: usize,
    src_side: PortFace,
    dst_side: PortFace,
) -> Vec<usize> {
    let (from_lane, to_lane) = (
        prepared.sizing.boxes[from].lane,
        prepared.sizing.boxes[to].lane,
    );
    let mut crossed = Vec::new();
    if to_lane > from_lane {
        if src_side == PortFace::West {
            crossed.push(from_lane);
        }
        crossed.extend(from_lane + 1..to_lane);
        if dst_side == PortFace::East {
            crossed.push(to_lane);
        }
    } else {
        if src_side == PortFace::East {
            crossed.push(from_lane);
        }
        crossed.extend((to_lane + 1..from_lane).rev());
        if dst_side == PortFace::West {
            crossed.push(to_lane);
        }
    }
    crossed
}

fn make_cross_task(
    prepared: &PreparedLayout<'_>,
    frames: &[Rect],
    columns: &ColumnPlan,
    route: TaskRoute<'_>,
) -> Option<CrossTask> {
    let crossed = crossed_lanes(
        prepared,
        route.from,
        route.to,
        route.src_side,
        route.dst_side,
    );
    if crossed.is_empty() {
        return None;
    }
    let src = prepared.sizing.resolve_port_pos(
        frames,
        &columns.elk_ports,
        route.from,
        route.src_id,
        route.src_port,
        route.src_side,
    );
    let dst = prepared.sizing.resolve_port_pos(
        frames,
        &columns.elk_ports,
        route.to,
        route.dst_id,
        route.dst_port,
        route.dst_side,
    );
    Some(CrossTask {
        id: route.id.to_string(),
        y_pref: (src.y + dst.y) / 2.0,
        crossed,
        slots: HashMap::new(),
    })
}

fn collect_cross_tasks(
    prepared: &PreparedLayout<'_>,
    frames: &[Rect],
    columns: &ColumnPlan,
) -> Vec<CrossTask> {
    let mut tasks = Vec::new();
    for &link in &prepared.sizing.cross {
        let (src_side, dst_side) = prepared.sizing.cross_sides(link);
        let src_id = prepared.sizing.cross_src_port(link);
        let dst_id = prepared.sizing.cross_dst_port(link);
        let src_port = super::super::ports::find_box_port(
            prepared.sizing.boxes[link.from].element,
            PortDirection::Output,
            &link.arrow.from_port,
        );
        let dst_port = super::super::ports::find_box_port(
            prepared.sizing.boxes[link.to].element,
            PortDirection::Input,
            &link.arrow.to_port,
        );
        if let Some(task) = make_cross_task(
            prepared,
            frames,
            columns,
            TaskRoute {
                id: &link.arrow.id,
                from: link.from,
                to: link.to,
                src_id: &src_id,
                dst_id: &dst_id,
                src_port,
                dst_port,
                src_side,
                dst_side,
            },
        ) {
            tasks.push(task);
        }
    }
    for bundle in &prepared.sizing.cross_bundles {
        let middle = bundle.mid_arrow();
        let src_port = super::super::ports::find_box_port(
            prepared.sizing.boxes[bundle.from].element,
            PortDirection::Output,
            &middle.from_port,
        );
        let dst_port = super::super::ports::find_box_port(
            prepared.sizing.boxes[bundle.to].element,
            PortDirection::Input,
            &middle.to_port,
        );
        if let Some(task) = make_cross_task(
            prepared,
            frames,
            columns,
            TaskRoute {
                id: &bundle.summary.id,
                from: bundle.from,
                to: bundle.to,
                src_id: &bundle.src_port_id,
                dst_id: &bundle.dst_port_id,
                src_port,
                dst_port,
                src_side: bundle.src_side,
                dst_side: bundle.dst_side,
            },
        ) {
            tasks.push(task);
        }
    }
    tasks.sort_by(|a, b| a.y_pref.total_cmp(&b.y_pref));
    tasks
}

fn assign_slots(
    prepared: &PreparedLayout<'_>,
    top: f64,
    lane_boxes: &[Vec<usize>],
    frames: &[Rect],
    stacks: &StackPlan,
    tasks: &mut [CrossTask],
) -> (HashMap<String, usize>, HashMap<usize, String>) {
    // Slot `s` in a non-empty lane: -1 (above box 0, only if its row > 0), 0..c-2 (gap s), c-1
    // (below the last box).
    let mut slot_count: HashMap<String, usize> = HashMap::new();
    let mut top_constraint: HashMap<usize, String> = HashMap::new();
    for task in tasks {
        for &lane in &task.crossed {
            let column = &lane_boxes[lane];
            let (Some(&first), Some(&last)) = (column.first(), column.last()) else {
                continue;
            };
            let mut candidates: Vec<(isize, f64)> = Vec::new();
            let first_frame = frames[first];
            if prepared.sizing.boxes[first].element.row.unwrap_or(0.0) > 0.0
                && task.y_pref < first_frame.y + first_frame.h / 2.0
            {
                candidates.push((-1, top + 16.0));
            }
            for (row, &box_index) in column[..column.len() - 1].iter().enumerate() {
                let used = stacks
                    .down_used
                    .get(&(box_index as isize))
                    .copied()
                    .unwrap_or(0.0);
                candidates.push((
                    row as isize,
                    frames[box_index].y + frames[box_index].h + used + 16.0,
                ));
            }
            candidates.push((
                column.len() as isize - 1,
                frames[last].y + frames[last].h + 16.0,
            ));
            candidates.sort_by(|a, b| {
                (a.1 - task.y_pref)
                    .abs()
                    .total_cmp(&(b.1 - task.y_pref).abs())
            });
            let chosen = candidates[0].0;
            task.slots.insert(lane, chosen);
            *slot_count.entry(format!("{lane}:{chosen}")).or_default() += 1;
            if chosen == -1 {
                top_constraint
                    .entry(lane)
                    .or_insert_with(|| task.id.clone());
            }
        }
    }
    (slot_count, top_constraint)
}

fn channels(first: f64, count: usize) -> Vec<f64> {
    (0..count)
        .map(|index| first + index as f64 * 14.0)
        .collect()
}

fn channel_plan(
    top: f64,
    lane_boxes: &[Vec<usize>],
    frames: &mut [Rect],
    tasks: &[CrossTask],
    slot_count: &HashMap<String, usize>,
    prepared: &PreparedLayout<'_>,
    stacks: &StackPlan,
) -> ChannelCoordinates {
    let mut channel_y: HashMap<String, Vec<f64>> = HashMap::new();
    // Kept apart from the slots: an arrow id is authored, so `{id}:{lane}` can spell a slot's key.
    let mut empty_y: HashMap<(String, usize), f64> = HashMap::new();
    let mut empty_crossings: HashMap<usize, Vec<f64>> = HashMap::new();
    for (lane, column) in lane_boxes.iter().enumerate() {
        if column.is_empty() {
            let mut ys: Vec<f64> = Vec::new();
            for task in tasks.iter().filter(|task| task.crossed.contains(&lane)) {
                let mut y = top.max(archlens_core::js::math_round(task.y_pref));
                while ys.iter().any(|previous| (previous - y).abs() < 14.0) {
                    y += 14.0;
                }
                ys.push(y);
                empty_y.insert((task.id.clone(), lane), y);
            }
            empty_crossings.insert(lane, ys);
            continue;
        }
        let slots = |slot: isize| {
            slot_count
                .get(&format!("{lane}:{slot}"))
                .copied()
                .unwrap_or(0)
        };
        let mut shift = 0.0;
        let top_count = slots(-1);
        if top_count > 0 {
            let ys = channels(top + 16.0, top_count);
            let first = column[0];
            let badge_extra = if prepared.sizing.boxes[first].element.marker.is_some() {
                8.0
            } else {
                0.0
            };
            let required = ys[ys.len() - 1] + 16.0 + badge_extra;
            channel_y.insert(format!("{lane}:-1"), ys);
            if required > frames[first].y {
                shift += required - frames[first].y;
            }
        }
        for (row, &box_index) in column.iter().enumerate() {
            frames[box_index].y += shift;
            let frame = frames[box_index];
            if row + 1 < column.len() {
                let count = slots(row as isize);
                if count > 0 {
                    let key_index = box_index as isize;
                    let down = stacks.down_used.get(&key_index).copied().unwrap_or(0.0);
                    let up = stacks.up_used.get(&key_index).copied().unwrap_or(0.0);
                    let ys = channels(frame.y + frame.h + down + 16.0, count);
                    let required = ys[ys.len() - 1] + 16.0 + up;
                    channel_y.insert(format!("{lane}:{row}"), ys);
                    let current = frames[column[row + 1]].y + shift;
                    if required > current {
                        shift += required - current;
                    }
                }
            }
        }
        let below = column.len() - 1;
        let below_count = slots(below as isize);
        if below_count > 0 {
            let last = frames[column[below]];
            channel_y.insert(
                format!("{lane}:{below}"),
                channels(last.y + last.h + 16.0, below_count),
            );
        }
    }
    ChannelCoordinates {
        channel_y,
        empty_y,
        empty_crossings,
    }
}

fn routes_from_channels(
    tasks: &[CrossTask],
    lane_boxes: &[Vec<usize>],
    columns: &ColumnPlan,
    gaps: &GapPlan,
    channel: &ChannelCoordinates,
) -> HashMap<String, Vec<CrossedGap>> {
    let mut cursor: HashMap<String, usize> = HashMap::new();
    let mut routes = HashMap::new();
    for task in tasks {
        let route = task
            .crossed
            .iter()
            .enumerate()
            .map(|(index, &lane)| {
                let y = if lane_boxes[lane].is_empty() {
                    channel.empty_y[&(task.id.clone(), lane)]
                } else {
                    let key = format!("{lane}:{}", task.slots[&lane]);
                    let ys = &channel.channel_y[&key];
                    let next = cursor.entry(key).or_default();
                    *next += 1;
                    ys[*next - 1]
                };
                let next_gap_mid_x = task.crossed.get(index + 1).map(|&next| {
                    let gap = lane.min(next);
                    columns.lane_x[gap] + columns.lane_w[gap] + gaps.gap_border_w[gap] / 2.0
                });
                CrossedGap { y, next_gap_mid_x }
            })
            .collect();
        routes.insert(task.id.clone(), route);
    }
    routes
}

pub(super) fn plan_channels(
    prepared: &PreparedLayout<'_>,
    top: f64,
    lane_boxes: &[Vec<usize>],
    frames: &mut [Rect],
    columns: &ColumnPlan,
    gaps: &GapPlan,
    stacks: &StackPlan,
) -> ChannelPlan {
    let mut tasks = collect_cross_tasks(prepared, frames, columns);
    let (slot_count, top_constraint) =
        assign_slots(prepared, top, lane_boxes, frames, stacks, &mut tasks);
    let coordinates = channel_plan(
        top,
        lane_boxes,
        frames,
        &tasks,
        &slot_count,
        prepared,
        stacks,
    );
    let routes = routes_from_channels(&tasks, lane_boxes, columns, gaps, &coordinates);
    ChannelPlan {
        routes,
        empty_crossings: coordinates.empty_crossings,
        top_constraint,
    }
}
