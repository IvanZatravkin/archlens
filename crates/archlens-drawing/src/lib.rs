//! Ordered card geometry shared by vector, raster and measurement outputs.
//! @feature review-picture-generation

pub mod escape;
pub use escape::escape_xml;

/// The one pattern a fill can name (`url(#hatch)`): a square user-space tile holding a vertical
/// line at `x = 0`, the whole tiling rotated by `HATCH_ANGLE` degrees about the origin. The tile
/// clips the line, so only the half of its width inside the tile shows.
pub const HATCH_TILE: f64 = 4.0;
pub const HATCH_ANGLE: f64 = 45.0;
pub const HATCH_STROKE_WIDTH: f64 = 1.3;
pub const HATCH_LINE: [f64; 4] = [0.0, 0.0, 0.0, HATCH_TILE];

// @topic svg-diagram-drawing
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Paint {
    Color(&'static str),
    Hatch,
}

// @topic svg-diagram-drawing
/// Centred on the outline, butt caps, miter joins.
#[derive(Clone, Debug, PartialEq)]
pub struct Stroke {
    pub color: &'static str,
    pub width: f64,
    /// `stroke-dasharray`; empty is solid.
    pub dash: Vec<f64>,
}

// @topic svg-diagram-drawing
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Segment<T = f64> {
    MoveTo {
        x: T,
        y: T,
    },
    LineTo {
        x: T,
        y: T,
    },
    /// The SVG `A` command, ending at `x`, `y`.
    ArcTo {
        rx: f64,
        ry: f64,
        x_axis_rotation: f64,
        large_arc: bool,
        sweep: bool,
        x: T,
        y: T,
    },
    Close,
}

// @topic svg-diagram-drawing
/// The rasterizer reads the printed decimal. The sidecar uses the original
/// value rounded by Math.round, which can differ at a half step.
#[derive(Clone, Debug)]
pub struct Coordinate {
    pub printed: String,
    pub raster: f64,
    pub bound: f64,
}

impl Coordinate {
    pub fn new(printed: String, bound: f64) -> Self {
        let raster = printed.parse().unwrap_or(f64::NAN);
        Self {
            printed,
            raster,
            bound,
        }
    }
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug, Default)]
pub struct Mark {
    pub kind: String,
    pub track: Option<String>,
    pub folder: Option<String>,
    pub area: Option<String>,
    pub total_units: Option<u64>,
}

// @topic svg-diagram-drawing
#[derive(Debug)]
pub struct Rect {
    pub x: Coordinate,
    pub y: Coordinate,
    pub width: Coordinate,
    pub height: Coordinate,
    pub radius: Option<f64>,
    pub fill: Option<Paint>,
    pub stroke: Option<&'static str>,
    pub stroke_width: f64,
    pub mark: Option<Mark>,
    pub submark: Option<Mark>,
}

// @topic svg-diagram-drawing
#[derive(Debug)]
pub struct Path {
    pub segments: Vec<Segment<Coordinate>>,
    pub fill: Option<Paint>,
    pub stroke: Option<Stroke>,
    pub flag: Option<&'static str>,
}

// @topic svg-diagram-drawing
#[derive(Debug)]
pub enum Element {
    Rect(Box<Rect>),
    Line {
        points: [Coordinate; 4],
        stroke: Stroke,
    },
    /// Adjacent paths form one glyph.
    Paths(Vec<Path>),
}

// @topic svg-diagram-drawing
#[derive(Debug)]
pub struct Label {
    pub text: String,
    pub role: String,
    pub x: Coordinate,
    pub y: Coordinate,
    pub size: f64,
    pub fill: &'static str,
    pub halo: Option<Stroke>,
    pub rotation: Option<f64>,
    pub bounds: [f64; 4],
}

// @topic svg-diagram-drawing
#[derive(Debug, Default)]
pub struct Layers {
    pub hatch: bool,
    pub body: Vec<Element>,
    pub labels: Vec<Label>,
}

// @topic svg-diagram-drawing
#[derive(Debug)]
pub struct Drawing {
    pub width: f64,
    pub height: f64,
    pub background: &'static str,
    pub layers: Layers,
}
