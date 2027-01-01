use crate::contract_svg::{BundleBracketGeometry, PortRowGeometry};
use crate::picture_route::LabelLine;
use archlens_report_model::records::{ReportElement, ReportLane, ReportPicture};

pub use archlens_report_model::geometry::{PictureFont, Point, Rect, TextClass, picture_font};

// @topic svg-diagram-drawing
#[derive(Clone, Debug, PartialEq)]
pub struct TextLine {
    pub text: String,
    pub cls: TextClass,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub proof_for: Option<String>,
}

impl LabelLine for TextLine {
    fn text(&self) -> &str {
        &self.text
    }
    fn class_name(&self) -> &str {
        self.cls.as_str()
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

// @topic svg-diagram-drawing
#[derive(Clone, Debug)]
pub struct LaneGeometry {
    pub lane: ReportLane,
    pub frame: Rect,
    pub header: Rect,
    pub lines: Vec<TextLine>,
    pub top_wire_constraint: Option<String>,
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug)]
pub struct ZoomLinkGeometry {
    pub text: String,
    pub target_id: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug)]
pub struct LabelledRect {
    pub rect: Rect,
    pub text: String,
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug)]
pub struct BoxGeometry {
    pub element: ReportElement,
    pub frame: Rect,
    pub lines: Vec<TextLine>,
    pub badge: Option<LabelledRect>,
    pub ports: Option<Vec<PortRowGeometry>>,
    pub zoom_link: Option<ZoomLinkGeometry>,
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug)]
pub struct ProofPill {
    pub rect: Rect,
    pub text: String,
    pub cls: String,
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug)]
pub struct WireGeometry {
    pub element: ReportElement,
    pub points: Vec<Point>,
    pub ports: [Point; 2],
    pub lines: Vec<TextLine>,
    pub badge: bool,
    pub proof_pill: Option<ProofPill>,
    pub from_panel_id: Option<String>,
    pub to_panel_id: Option<String>,
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug)]
pub struct PictureGeometry {
    pub picture: ReportPicture,
    pub width: f64,
    pub height: f64,
    pub lanes: Vec<LaneGeometry>,
    pub boxes: Vec<BoxGeometry>,
    pub wires: Vec<WireGeometry>,
    pub bundles: Option<Vec<BundleBracketGeometry>>,
    pub empty: Vec<TextLine>,
}
