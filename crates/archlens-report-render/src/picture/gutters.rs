use std::collections::{HashMap, HashSet};

use crate::picture_route::{PARALLEL_WIRE_GAP, PIN_CLEARANCE, PortFace};

use super::ports::LANE_PAD;
use super::sizing::{PreparedLayout, has_port};

pub(super) struct GutterPlan {
    pub(super) drop_off_l: Vec<f64>,
    pub(super) drop_off_r: Vec<f64>,
    pub(super) side_pad_l: Vec<f64>,
    pub(super) side_pad_r: Vec<f64>,
    in_lane_has_bundle: HashSet<usize>,
    ports_on: HashMap<(usize, char), usize>,
}

impl GutterPlan {
    pub(super) fn gutter_base(&self, lane: usize) -> f64 {
        if self.in_lane_has_bundle.contains(&lane) {
            18.0
        } else {
            PIN_CLEARANCE
        }
    }

    pub(super) fn height_of(&self, prepared: &PreparedLayout<'_>, box_index: usize) -> f64 {
        let count = |side| {
            self.ports_on
                .get(&(
                    prepared.index[prepared.sizing.boxes[box_index].element.id.as_str()],
                    side,
                ))
                .copied()
                .unwrap_or(0)
        };
        prepared
            .sizing
            .height_of(box_index, count('E').max(count('W')))
    }
}

pub(super) fn side_of(face: PortFace) -> char {
    if face == PortFace::East { 'E' } else { 'W' }
}

fn side_port_loads(prepared: &PreparedLayout<'_>) -> HashMap<(usize, char), usize> {
    let mut ports_on: HashMap<(usize, char), usize> = HashMap::new();
    for &link in &prepared.sizing.cross {
        let right = prepared.sizing.goes_right(link.from, link.to);
        *ports_on
            .entry((link.from, if right { 'E' } else { 'W' }))
            .or_default() += 1;
        *ports_on
            .entry((link.to, if right { 'W' } else { 'E' }))
            .or_default() += 1;
    }
    for bundle in &prepared.sizing.cross_bundles {
        *ports_on
            .entry((bundle.from, side_of(bundle.src_side)))
            .or_default() += 1;
        *ports_on
            .entry((bundle.to, side_of(bundle.dst_side)))
            .or_default() += 1;
    }
    ports_on
}

fn in_lane_loads(prepared: &PreparedLayout<'_>) -> (HashMap<(usize, char), usize>, HashSet<usize>) {
    let mut sides: HashMap<(usize, char), usize> = HashMap::new();
    let mut has_bundle: HashSet<usize> = HashSet::new();
    for &link in &prepared.calls {
        let lane = prepared.sizing.boxes[link.from].lane;
        if has_port(prepared, link) {
            *sides.entry((lane, 'R')).or_default() += 1;
            *sides.entry((lane, 'L')).or_default() += 1;
        } else if link.to.abs_diff(link.from) > 1 {
            *sides.entry((lane, 'L')).or_default() += 1;
        }
    }
    for bundle in &prepared.call_bundles {
        let lane = prepared.sizing.boxes[bundle.from].lane;
        has_bundle.insert(lane);
        *sides.entry((lane, 'R')).or_default() += 1;
        if super::sizing::ends_on_input(prepared, bundle) {
            *sides.entry((lane, 'L')).or_default() += 1;
        }
    }
    (sides, has_bundle)
}

fn outer_loads(prepared: &PreparedLayout<'_>, last_lane: usize) -> ((usize, bool), (usize, bool)) {
    let (mut west, mut east) = ((0usize, false), (0usize, false));
    for &link in &prepared.sizing.cross {
        let (src, dst) = prepared.sizing.cross_sides(link);
        if prepared.sizing.boxes[link.to].lane == 0 && dst == PortFace::West {
            west.0 += 1;
        }
        if prepared.sizing.boxes[link.from].lane == last_lane && src == PortFace::East {
            east.0 += 1;
        }
    }
    for bundle in &prepared.sizing.cross_bundles {
        if prepared.sizing.boxes[bundle.to].lane == 0 && bundle.dst_side == PortFace::West {
            west = (west.0 + 1, true);
        }
        if prepared.sizing.boxes[bundle.from].lane == last_lane && bundle.src_side == PortFace::East
        {
            east = (east.0 + 1, true);
        }
    }
    (west, east)
}

fn in_lane_max_off(
    lane: usize,
    side: char,
    loads: &HashMap<(usize, char), usize>,
    in_lane_has_bundle: &HashSet<usize>,
) -> f64 {
    let count = loads.get(&(lane, side)).copied().unwrap_or(0);
    if count == 0 {
        return 0.0;
    }
    let gutter_base = if in_lane_has_bundle.contains(&lane) {
        18.0
    } else {
        PIN_CLEARANCE
    };
    gutter_base + (count - 1) as f64 * PARALLEL_WIRE_GAP
}

fn drop_off_for(
    lane: usize,
    side: char,
    last_lane: usize,
    loads: &HashMap<(usize, char), usize>,
    in_lane_has_bundle: &HashSet<usize>,
) -> f64 {
    let in_max = in_lane_max_off(lane, side, loads, in_lane_has_bundle);
    if (lane == 0 && side == 'L') || (lane == last_lane && side == 'R') {
        return if in_max > 0.0 {
            in_max + PARALLEL_WIRE_GAP
        } else {
            PIN_CLEARANCE
        };
    }
    if in_max > 0.0 {
        LANE_PAD.max(in_max + 6.0) + 4.0
    } else {
        PIN_CLEARANCE
    }
}

fn side_pad_for(
    lane: usize,
    side: char,
    last_lane: usize,
    loads: &HashMap<(usize, char), usize>,
    in_lane_has_bundle: &HashSet<usize>,
    outer_west: (usize, bool),
    outer_east: (usize, bool),
) -> f64 {
    let in_max = in_lane_max_off(lane, side, loads, in_lane_has_bundle);
    let (count, has_bundle) = if lane == 0 && side == 'L' {
        outer_west
    } else if lane == last_lane && side == 'R' {
        outer_east
    } else {
        (0, false)
    };
    let drop_off = drop_off_for(lane, side, last_lane, loads, in_lane_has_bundle);
    let outer_max = if count > 0 {
        let first = if has_bundle {
            (10.0 + PARALLEL_WIRE_GAP).max(drop_off)
        } else {
            drop_off
        };
        first + (count - 1) as f64 * PARALLEL_WIRE_GAP
    } else {
        0.0
    };
    let max_wire_off = in_max.max(outer_max);
    if max_wire_off > 0.0 {
        LANE_PAD.max(max_wire_off + 6.0)
    } else {
        LANE_PAD
    }
}

pub(super) fn plan_gutters(prepared: &PreparedLayout<'_>) -> GutterPlan {
    let lane_count = prepared.active_lanes.len();
    let last_lane = lane_count.saturating_sub(1);
    let ports_on = side_port_loads(prepared);
    let (in_lane_sides, in_lane_has_bundle) = in_lane_loads(prepared);
    let (outer_west, outer_east) = outer_loads(prepared, last_lane);
    let drop_off_l: Vec<f64> = (0..lane_count)
        .map(|lane| drop_off_for(lane, 'L', last_lane, &in_lane_sides, &in_lane_has_bundle))
        .collect();
    let drop_off_r: Vec<f64> = (0..lane_count)
        .map(|lane| drop_off_for(lane, 'R', last_lane, &in_lane_sides, &in_lane_has_bundle))
        .collect();
    let side_pad_l: Vec<f64> = (0..lane_count)
        .map(|lane| {
            side_pad_for(
                lane,
                'L',
                last_lane,
                &in_lane_sides,
                &in_lane_has_bundle,
                outer_west,
                outer_east,
            )
        })
        .collect();
    let side_pad_r: Vec<f64> = (0..lane_count)
        .map(|lane| {
            side_pad_for(
                lane,
                'R',
                last_lane,
                &in_lane_sides,
                &in_lane_has_bundle,
                outer_west,
                outer_east,
            )
        })
        .collect();
    GutterPlan {
        drop_off_l,
        drop_off_r,
        side_pad_l,
        side_pad_r,
        in_lane_has_bundle,
        ports_on,
    }
}
