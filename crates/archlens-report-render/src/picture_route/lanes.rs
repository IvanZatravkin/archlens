use archlens_core::js::number_to_string as num;

use super::geometry::{RoutePoint, RouteRect};
use super::placement::simplify_orthogonal;
use super::separation::at;

// @topic orthogonal-edge-routing
#[derive(Clone, Copy, Debug)]
pub struct InLaneCallRouteInput {
    pub from: RouteRect,
    pub to: RouteRect,
    pub down: bool,
    pub between: bool,
    pub left_gutter: f64,
    pub right_gutter: f64,
    pub from_pin: Option<RoutePoint>,
    pub to_pin: Option<RoutePoint>,
    pub gap_y: Option<f64>,
    pub center_offset: Option<f64>,
}

// @topic orthogonal-edge-routing
/// Routes one in-lane call orthogonally, using a dedicated turnaround channel `gap_y` for EAST↔WEST
/// pin edges.
pub fn route_in_lane_call(input: InLaneCallRouteInput) -> Vec<RoutePoint> {
    let InLaneCallRouteInput {
        from,
        to,
        down,
        between,
        left_gutter,
        right_gutter,
        from_pin,
        to_pin,
        gap_y,
        center_offset,
    } = input;
    if from_pin.is_some() || to_pin.is_some() {
        let start = from_pin.unwrap_or_else(|| at(from.x + from.w, from.y + from.h / 2.0));
        let end = to_pin.unwrap_or_else(|| at(to.x, to.y + to.h / 2.0));
        let start_gutter = if start.x >= from.x + from.w / 2.0 {
            right_gutter
        } else {
            left_gutter
        };
        let end_gutter = if end.x >= to.x + to.w / 2.0 {
            right_gutter
        } else {
            left_gutter
        };
        if start_gutter == end_gutter {
            return vec![
                start,
                at(start_gutter, start.y),
                at(start_gutter, end.y),
                end,
            ];
        }
        let turn = gap_y.unwrap_or(if down {
            from.y + from.h + 10.0
        } else {
            from.y - 10.0
        });
        return vec![
            start,
            at(start_gutter, start.y),
            at(start_gutter, turn),
            at(end_gutter, turn),
            at(end_gutter, end.y),
            end,
        ];
    }
    if between {
        let (from_mid, to_mid) = (from.y + from.h / 2.0, to.y + to.h / 2.0);
        return vec![
            at(from.x, from_mid),
            at(left_gutter, from_mid),
            at(left_gutter, to_mid),
            at(to.x, to_mid),
        ];
    }
    let x = from.x + from.w / 2.0 + center_offset.unwrap_or(0.0);
    vec![
        at(x, if down { from.y + from.h } else { from.y }),
        at(x, if down { to.y } else { to.y + to.h }),
    ]
}

// @topic orthogonal-edge-routing
#[derive(Clone, Copy, Debug)]
pub struct InLaneBundleRouteInput<'a> {
    pub from_frame: RouteRect,
    pub to_frame: RouteRect,
    pub down: bool,
    pub left_gutter: f64,
    pub right_gutter: f64,
    pub src_pins: &'a [RoutePoint],
    pub dst_pins: &'a [RoutePoint],
    pub gap_y: Option<f64>,
}

// @topic orthogonal-edge-routing
#[derive(Clone, Debug)]
pub struct BundleRoute {
    pub points: Vec<RoutePoint>,
    pub bracket_paths: Vec<String>,
}

/// The distinct values of `ys` in first-seen order.
pub(crate) fn distinct(ys: &[f64]) -> Vec<f64> {
    let mut out: Vec<f64> = Vec::new();
    for &y in ys {
        if !out.contains(&y) {
            out.push(y);
        }
    }
    out
}

/// `[Math.min(...values), Math.max(...values)]`.
pub(crate) fn min_max(values: &[f64]) -> (f64, f64) {
    values
        .iter()
        .fold((f64::INFINITY, f64::NEG_INFINITY), |(lo, hi), &v| {
            (lo.min(v), hi.max(v))
        })
}

// @topic orthogonal-edge-routing
/// Routes one in-lane bundle, emitting both bracket rail paths and its orthogonal trunk points.
pub fn route_in_lane_bundle(input: InLaneBundleRouteInput<'_>) -> BundleRoute {
    let InLaneBundleRouteInput {
        from_frame,
        to_frame,
        down,
        left_gutter,
        right_gutter,
        src_pins,
        dst_pins,
        gap_y,
    } = input;
    let src_is_east = src_pins[0].x >= from_frame.x + from_frame.w / 2.0;
    let dst_is_east = dst_pins[0].x >= to_frame.x + to_frame.w / 2.0;
    let src_ys: Vec<f64> = src_pins.iter().map(|p| p.y).collect();
    let dst_ys: Vec<f64> = dst_pins.iter().map(|p| p.y).collect();
    let src_edge_x = if src_is_east {
        from_frame.x + from_frame.w
    } else {
        from_frame.x
    };
    let dst_edge_x = if dst_is_east {
        to_frame.x + to_frame.w
    } else {
        to_frame.x
    };
    let src_rail_x = if src_is_east {
        src_edge_x + 10.0
    } else {
        src_edge_x - 10.0
    };
    let dst_rail_x = if dst_is_east {
        dst_edge_x + 10.0
    } else {
        dst_edge_x - 10.0
    };
    let (src_min, src_max) = min_max(&src_ys);
    let (dst_min, dst_max) = min_max(&dst_ys);
    let mut bracket_paths = Vec::new();
    let path = |x1: f64, y1: f64, x2: f64, y2: f64| {
        format!("M{},{}L{},{}", num(x1), num(y1), num(x2), num(y2))
    };
    for y in distinct(&src_ys) {
        bracket_paths.push(path(src_edge_x, y, src_rail_x, y));
    }
    if src_max - src_min > 0.5 {
        bracket_paths.push(path(src_rail_x, src_min, src_rail_x, src_max));
    }
    for y in distinct(&dst_ys) {
        bracket_paths.push(path(dst_rail_x, y, dst_edge_x, y));
    }
    if dst_max - dst_min > 0.5 {
        bracket_paths.push(path(dst_rail_x, dst_min, dst_rail_x, dst_max));
    }
    let src_mid = (src_min + src_max) / 2.0;
    let dst_mid = (dst_min + dst_max) / 2.0;
    let start_gutter = if src_is_east {
        right_gutter
    } else {
        left_gutter
    };
    let end_gutter = if dst_is_east {
        right_gutter
    } else {
        left_gutter
    };
    let turn = gap_y.unwrap_or(if down {
        from_frame.y + from_frame.h + 10.0
    } else {
        from_frame.y - 10.0
    });
    let points = if start_gutter == end_gutter {
        vec![
            at(src_rail_x, src_mid),
            at(start_gutter, src_mid),
            at(start_gutter, dst_mid),
            at(dst_rail_x, dst_mid),
        ]
    } else {
        vec![
            at(src_rail_x, src_mid),
            at(start_gutter, src_mid),
            at(start_gutter, turn),
            at(end_gutter, turn),
            at(end_gutter, dst_mid),
            at(dst_rail_x, dst_mid),
        ]
    };
    BundleRoute {
        points,
        bracket_paths,
    }
}

// @topic orthogonal-edge-routing
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PortFace {
    East,
    West,
}

// @topic orthogonal-edge-routing
#[derive(Clone, Copy, Debug)]
pub struct CrossedGap {
    pub y: f64,
    pub next_gap_mid_x: Option<f64>,
}

// @topic orthogonal-edge-routing
pub struct CrossLaneRouteInput<'a> {
    pub src_pin: RoutePoint,
    pub dst_pin: RoutePoint,
    pub src_side: PortFace,
    pub dst_side: PortFace,
    pub src_jog_x: f64,
    pub dst_jog_x: f64,
    pub crossed: &'a [CrossedGap],
}

// @topic orthogonal-edge-routing
/// Builds a clean orthogonal cross-lane polyline through zero or more crossed-lane horizontal
/// corridors.
pub fn build_cross_lane_route(input: CrossLaneRouteInput<'_>) -> Vec<RoutePoint> {
    let CrossLaneRouteInput {
        src_pin,
        dst_pin,
        src_jog_x,
        dst_jog_x,
        crossed,
        ..
    } = input;
    let (Some(first), Some(last)) = (crossed.first(), crossed.last()) else {
        if (src_pin.y - dst_pin.y).abs() <= 0.5 {
            return vec![src_pin, dst_pin];
        }
        return simplify_orthogonal(&[
            src_pin,
            at(src_jog_x, src_pin.y),
            at(src_jog_x, dst_pin.y),
            dst_pin,
        ]);
    };
    let mut points = vec![src_pin, at(src_jog_x, src_pin.y), at(src_jog_x, first.y)];
    for pair in crossed.windows(2) {
        let (cur, next) = (pair[0], pair[1]);
        if let Some(mid) = cur.next_gap_mid_x
            && (cur.y - next.y).abs() > 0.5
        {
            points.extend([at(mid, cur.y), at(mid, next.y)]);
        }
    }
    points.extend([at(dst_jog_x, last.y), at(dst_jog_x, dst_pin.y), dst_pin]);
    simplify_orthogonal(&points)
}
