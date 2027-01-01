//! What a picture's SVG says, as data, so that the PNG is drawn without parsing the SVG.
//!
//! Lengths and coordinates are the rounded numbers printed in the SVG, in SVG units. Colours are
//! `#rrggbb`. Text is Liberation Sans, regular weight, anchored at the start of its baseline.

use archlens_core::LIGHT;

use crate::model::PictureRenderResult;

pub use archlens_drawing::{
    HATCH_ANGLE, HATCH_LINE, HATCH_STROKE_WIDTH, HATCH_TILE, Paint, Segment, Stroke,
};
pub const HATCH_COLOR: &str = LIGHT.untouched;

// @topic svg-diagram-drawing
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rotation {
    pub degrees: f64,
    pub cx: f64,
    pub cy: f64,
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug, PartialEq)]
pub enum Shape {
    Rect {
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        /// Corner radius; 0 is square.
        rx: f64,
        fill: Option<Paint>,
        stroke: Option<Stroke>,
    },
    Line {
        x1: f64,
        y1: f64,
        x2: f64,
        y2: f64,
        stroke: Stroke,
    },
    Path {
        segments: Vec<Segment>,
        fill: Option<Paint>,
        stroke: Option<Stroke>,
    },
    Text {
        /// Unescaped.
        text: String,
        x: f64,
        y: f64,
        size: f64,
        fill: &'static str,
        /// `paint-order="stroke"`: the whole run is stroked first, then filled over it.
        halo: Option<Stroke>,
        rotate: Option<Rotation>,
    },
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug, PartialEq)]
pub struct RenderedPicture {
    pub picture: PictureRenderResult,
    /// In painting order: the canvas background, every other shape, then every label.
    pub shapes: Vec<Shape>,
}
