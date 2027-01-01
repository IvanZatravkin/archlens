//! Port of `src/report/picture-route.ts`.

mod geometry;
mod lanes;
mod obstacles;
mod placement;
mod separation;

pub use geometry::{
    GapBounds, LabelLine, LabelLineSpec, LabelPill, LabelPlacement, MIN_BUNDLE_WIRE_CLEARANCE,
    MIN_WIRE_CLEARANCE, PARALLEL_WIRE_GAP, PIN_CLEARANCE, RoutePoint, RouteRect, RouteSegment,
    line_hit_rect, line_tight_rect, parse_bracket_segments, points_to_segments, rects_overlap,
    segment_crosses_rect,
};
pub use lanes::{
    BundleRoute, CrossLaneRouteInput, CrossedGap, InLaneBundleRouteInput, InLaneCallRouteInput,
    PortFace, build_cross_lane_route, route_in_lane_bundle, route_in_lane_call,
};
pub(crate) use lanes::{distinct, min_max};
pub use obstacles::rect_dist_to_segments;
pub use placement::{PlaceLabelClearInput, place_label_clear, simplify_orthogonal};
pub use separation::{gap_segment_y, separate_vertical_segments};
