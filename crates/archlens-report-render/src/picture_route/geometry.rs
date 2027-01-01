use std::sync::LazyLock;

use regex::Regex;

pub use archlens_report_model::geometry::{Point as RoutePoint, Rect as RouteRect};

pub const PIN_CLEARANCE: f64 = 14.0;
pub const PARALLEL_WIRE_GAP: f64 = 8.0;
pub const MIN_WIRE_CLEARANCE: f64 = 5.0;
pub const MIN_BUNDLE_WIRE_CLEARANCE: f64 = 6.0;

pub type RouteSegment = (RoutePoint, RoutePoint);

// @topic orthogonal-edge-routing
#[derive(Clone, Debug, PartialEq)]
pub struct LabelLineSpec {
    pub text: String,
    pub cls: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
}

// @topic orthogonal-edge-routing
/// Lets a caller place its own line type.
pub trait LabelLine {
    fn text(&self) -> &str;
    fn class_name(&self) -> &str;
    fn x(&self) -> f64;
    fn y(&self) -> f64;
    fn w(&self) -> f64;
}

impl LabelLine for LabelLineSpec {
    fn text(&self) -> &str {
        &self.text
    }
    fn class_name(&self) -> &str {
        &self.cls
    }
    fn x(&self) -> f64 {
        self.x
    }
    fn y(&self) -> f64 {
        self.y
    }
    fn w(&self) -> f64 {
        self.w
    }
}

// @topic orthogonal-edge-routing
#[derive(Clone, Debug)]
pub struct LabelPill {
    pub rect: RouteRect,
    pub text: String,
    pub cls: String,
}

// @topic orthogonal-edge-routing
#[derive(Clone, Debug)]
pub struct LabelPlacement<L = LabelLineSpec> {
    pub lines: Vec<L>,
    pub proof_pill: Option<LabelPill>,
}

// @topic rect-geometry
pub fn rects_overlap(a: RouteRect, b: RouteRect) -> bool {
    a.x < b.x + b.w - 0.5 && b.x < a.x + a.w - 0.5 && a.y < b.y + b.h - 0.5 && b.y < a.y + a.h - 0.5
}

// @topic rect-geometry
pub fn segment_crosses_rect(rect: RouteRect, p: RoutePoint, q: RoutePoint) -> bool {
    let r = rect;
    if (p.y - q.y).abs() <= 0.5 {
        let (a, b) = (p.x.min(q.x), p.x.max(q.x));
        return p.y > r.y + 0.5 && p.y < r.y + r.h - 0.5 && a < r.x + r.w - 0.5 && b > r.x + 0.5;
    }
    let (a, b) = (p.y.min(q.y), p.y.max(q.y));
    p.x > r.x + 0.5 && p.x < r.x + r.w - 0.5 && a < r.y + r.h - 0.5 && b > r.y + 0.5
}

// @topic rect-geometry
pub fn line_tight_rect(line: &dyn LabelLine, font_size: f64) -> RouteRect {
    RouteRect {
        x: line.x(),
        y: line.y() - font_size,
        w: line.w(),
        h: font_size * 1.25,
    }
}

// @topic rect-geometry
pub fn line_hit_rect(line: &dyn LabelLine, font_size: f64) -> RouteRect {
    RouteRect {
        x: line.x() - 1.0,
        y: line.y() - font_size * 1.15,
        w: line.w() + 2.0,
        h: font_size * 1.45,
    }
}

// @topic orthogonal-edge-routing
pub fn points_to_segments(points: &[RoutePoint]) -> Vec<RouteSegment> {
    points.windows(2).map(|pair| (pair[0], pair[1])).collect()
}

// @topic orthogonal-edge-routing
/// Parses `M`/`L` orthogonal rail commands from bundle bracket SVG path strings.
pub fn parse_bracket_segments(bracket_paths: &[String]) -> Vec<RouteSegment> {
    static COMMAND: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"([ML])\s*([-+]?[0-9]*\.?[0-9]+)\s*,\s*([-+]?[0-9]*\.?[0-9]+)")
            .expect("a valid pattern")
    });
    let mut segments = Vec::new();
    for d in bracket_paths {
        let mut previous: Option<RoutePoint> = None;
        for m in COMMAND.captures_iter(d) {
            let number = |i: usize| m[i].parse().expect("the pattern matches a number");
            let point = RoutePoint {
                x: number(2),
                y: number(3),
            };
            if let Some(from) = previous
                && &m[1] == "L"
            {
                segments.push((from, point));
            }
            previous = Some(point);
        }
    }
    segments
}

// @topic orthogonal-edge-routing
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GapBounds {
    pub min_x: f64,
    pub max_x: f64,
}
