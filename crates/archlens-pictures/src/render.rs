//! Mirrors `src/pictures/render.ts`.

use crate::draw::RenderedPicture;
use crate::font::measure_text;
use crate::model::{PictureSidecar, SidecarRow};
use archlens_core::LIGHT;
use archlens_core::js::{math_round, to_fixed};
use archlens_drawing::{Coordinate, Drawing, Element, Label, Layers, Mark, Paint, Rect, Stroke};

pub(crate) const M: f64 = 6.0;

// @topic visual-color-tokens
/// Track and category fills; the boards keep one meaning per hue and the legend names each.
pub struct Colors {
    pub removed: &'static str,
    pub added: &'static str,
    pub modified: &'static str,
    pub neutral: &'static str,
    pub cat_a: &'static str,
    pub cat_b: &'static str,
    pub cat_c: &'static str,
}

pub const COLORS: Colors = Colors {
    removed: LIGHT.removed,
    added: LIGHT.added,
    modified: LIGHT.modified,
    neutral: LIGHT.line,
    cat_a: LIGHT.cat1,
    cat_b: LIGHT.cat3,
    cat_c: LIGHT.cat4,
};

pub(crate) fn round_n(v: f64, digits: u32) -> f64 {
    let f = 10_f64.powi(digits as i32);
    math_round(v * f) / f
}

pub(crate) fn fixed(v: f64, digits: u32) -> Coordinate {
    Coordinate::new(to_fixed(v, digits), round_n(v, digits))
}

pub(crate) fn solid(color: &'static str, width: f64) -> Stroke {
    Stroke {
        color,
        width,
        dash: Vec::new(),
    }
}

// @topic svg-diagram-drawing
#[derive(Clone, Copy, Debug, Default)]
pub struct TextOpts {
    pub rotate: bool,
    pub halo: bool,
    pub size: Option<f64>,
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug, Default)]
pub struct RectOpts {
    pub fill: Option<Paint>,
    pub stroke: Option<&'static str>,
    pub sw: Option<f64>,
    pub xd: Option<u32>,
    pub rx: Option<f64>,
    pub mark: Option<Mark>,
    pub submark: Option<Mark>,
}

// @topic svg-diagram-drawing
#[derive(Clone, Copy, Debug)]
pub enum LegendPart {
    Text(&'static str),
    Swatch(&'static str),
    Frame(&'static str),
    Dash(&'static str),
    Symbol(fn(&mut Canvas, f64, f64) -> f64),
}

// @topic svg-diagram-drawing
#[derive(Debug)]
pub struct Canvas {
    pub layers: Layers,
    pub side: PictureSidecar,
    pub size: f64,
}

impl Canvas {
    /// TypeScript's default `size` is 13.
    pub fn new(size: f64) -> Self {
        Canvas {
            layers: Layers::default(),
            side: PictureSidecar::default(),
            size,
        }
    }

    pub fn text(&mut self, s: &str, x: f64, y: f64, role: &str, opts: TextOpts) -> f64 {
        let sz = opts.size.unwrap_or(self.size);
        let rotate = opts.rotate;
        let w = measure_text(s, sz);
        let (left, baseline) = (fixed(x, 1), fixed(y, 1));
        let bounds = if rotate {
            [
                round_n(x - 0.78 * sz, 1),
                round_n(y - w, 1),
                round_n(x + 0.22 * sz, 1),
                baseline.bound,
            ]
        } else {
            [
                left.bound,
                round_n(y - 0.78 * sz, 1),
                round_n(x + w, 1),
                round_n(y + 0.22 * sz, 1),
            ]
        };
        self.layers.labels.push(Label {
            text: s.to_string(),
            role: role.to_string(),
            x: left,
            y: baseline,
            size: sz,
            fill: LIGHT.ink,
            halo: opts.halo.then(|| solid(LIGHT.canvas, 3.5)),
            rotation: rotate.then_some(-90.0),
            bounds,
        });
        x + w
    }

    pub fn rect(&mut self, x: f64, y: f64, w: f64, h: f64, opts: RectOpts) {
        let xd = opts.xd.unwrap_or(1);
        let rounded_height = round_n(h, 1);
        let corner = opts.rx.filter(|r| *r != 0.0 && !r.is_nan());
        self.layers.body.push(Element::Rect(Box::new(Rect {
            x: fixed(x, xd),
            y: fixed(y, 1),
            width: fixed(w, xd),
            height: Coordinate::new(to_fixed(rounded_height, 1), rounded_height),
            radius: corner,
            fill: opts.fill,
            stroke: opts.stroke,
            stroke_width: opts.sw.unwrap_or(1.0),
            mark: opts.mark,
            submark: opts.submark,
        })));
    }

    /// TypeScript's defaults are `sw` 1 and no `dash`.
    pub fn line(
        &mut self,
        from: [f64; 2],
        to: [f64; 2],
        color: &'static str,
        sw: f64,
        dash: Option<[f64; 2]>,
    ) {
        self.layers.body.push(Element::Line {
            points: [from[0], from[1], to[0], to[1]].map(|v| fixed(v, 1)),
            stroke: Stroke {
                color,
                width: sw,
                dash: dash.map_or_else(Vec::new, Vec::from),
            },
        });
    }

    pub fn legend(&mut self, y: f64, parts: &[LegendPart]) -> f64 {
        let mut x = M;
        for &part in parts {
            match part {
                LegendPart::Text(val) => {
                    x = self.text(val, x, y, "legend", TextOpts::default()) + 7.0;
                }
                LegendPart::Swatch(val) => {
                    let opts = RectOpts {
                        fill: Some(Paint::Color(val)),
                        stroke: Some(LIGHT.line),
                        ..Default::default()
                    };
                    self.rect(x, y - 11.0, 12.0, 12.0, opts);
                    x += 16.0;
                }
                LegendPart::Frame(val) => {
                    let opts = RectOpts {
                        fill: Some(Paint::Color(LIGHT.canvas)),
                        stroke: Some(val),
                        sw: Some(2.2),
                        ..Default::default()
                    };
                    self.rect(x, y - 11.0, 12.0, 12.0, opts);
                    x += 16.0;
                }
                LegendPart::Symbol(draw) => x = draw(self, x, y) + 7.0,
                LegendPart::Dash(val) => {
                    self.line(
                        [x, y - 5.0],
                        [x + 18.0, y - 5.0],
                        val,
                        2.4,
                        Some([5.0, 3.0]),
                    );
                    x += 22.0;
                }
            }
        }
        x
    }

    pub fn finish(self, w: f64, h: f64) -> RenderedPicture {
        crate::adapters::render(
            Drawing {
                width: w.ceil(),
                height: h.ceil(),
                background: LIGHT.canvas,
                layers: self.layers,
            },
            self.side,
        )
    }
}

pub(crate) fn label_width<'a>(labels: impl Iterator<Item = &'a str>, size: f64) -> f64 {
    labels
        .map(|label| measure_text(label, size))
        .reduce(f64::max)
        .unwrap_or(40.0)
}

pub(crate) fn largest(values: impl Iterator<Item = u64>) -> f64 {
    values.max().unwrap_or(0) as f64
}

/// Surface bands under every second group of five rows.
pub(crate) fn row_bands(c: &mut Canvas, n: usize, y0: f64, rh: f64, width: f64) {
    for k in (0..n).step_by(5) {
        if (k / 5) % 2 == 1 {
            let opts = RectOpts {
                fill: Some(Paint::Color(LIGHT.surface)),
                ..Default::default()
            };
            c.rect(
                M,
                y0 + k as f64 * rh,
                width,
                (n - k).min(5) as f64 * rh,
                opts,
            );
        }
    }
}

/// Row rules, running under the labels on every fifth.
pub(crate) fn row_rules(c: &mut Canvas, n: usize, y0: f64, rh: f64, x0: f64, right: f64) {
    for k in 0..=n {
        let fifth = k % 5 == 0;
        let y = y0 + k as f64 * rh;
        let color = if fifth {
            LIGHT.untouched
        } else {
            LIGHT.surface
        };
        c.line(
            [if fifth { M } else { x0 }, y],
            [right, y],
            color,
            1.0,
            None,
        );
    }
}

pub(crate) fn row_label(c: &mut Canvas, label: &str, y: f64, rh: f64, baseline: f64) {
    c.text(label, M, baseline, "row-label", TextOpts::default());
    c.side.rows.push(SidecarRow {
        label: label.to_string(),
        y: [y, rh],
    });
}

pub(crate) fn bar(track: &str, folder: &str) -> Option<Mark> {
    Some(Mark {
        kind: "bar".to_string(),
        track: Some(track.to_string()),
        folder: Some(folder.to_string()),
        ..Default::default()
    })
}

pub(crate) fn folder_mark(kind: &str, folder: &str) -> Option<Mark> {
    Some(Mark {
        kind: kind.to_string(),
        folder: Some(folder.to_string()),
        ..Default::default()
    })
}

pub(crate) fn kind_mark(kind: &str) -> Option<Mark> {
    Some(Mark {
        kind: kind.to_string(),
        ..Default::default()
    })
}

pub(crate) fn header(c: &mut Canvas, label: &str, x: f64, y: f64) {
    c.text(label, x, y, "track-header", TextOpts::default());
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::draw::Shape;

    #[test]
    fn shapes_follow_the_svg_numbers_with_labels_painted_last() {
        let mut c = Canvas::new(13.0);
        c.text("a", 1.25, 20.0, "row-label", TextOpts::default());
        let opts = RectOpts {
            xd: Some(3),
            mark: kind_mark("cell"),
            ..Default::default()
        };
        c.rect(1.0005, 2.25, 3.0, 4.0, opts);
        let drawn = c.finish(10.2, 30.0);
        assert!(
            drawn
                .picture
                .svg
                .contains("<rect x=\"1.000\" y=\"2.3\" width=\"3.000\" height=\"4.0\"")
        );
        let [
            Shape::Rect { width, .. },
            Shape::Rect { x, y, .. },
            Shape::Text { x: tx, .. },
        ] = &drawn.shapes[..]
        else {
            panic!("background, rectangle, label: {:?}", drawn.shapes);
        };
        assert_eq!((*width, *x, *y, *tx), (11.0, 1.0, 2.3, 1.3));
        assert_eq!(drawn.picture.sidecar.marks[0].r#box, [1.001, 2.3, 3.0, 4.0]);
    }
}
