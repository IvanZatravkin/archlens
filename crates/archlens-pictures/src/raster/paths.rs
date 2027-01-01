use std::f64::consts::{FRAC_PI_2, TAU};

use ab_glyph::{Font, FontRef, GlyphId, OutlineCurve, Point};
use icu_normalizer::properties::CanonicalCompositionBorrowed;
use tiny_skia::{Path, PathBuilder};

use crate::draw::Segment;

/// The outline of an SVG `rect`, whose corner radius shrinks to half of a short side.
pub(super) fn rect_segments(x: f64, y: f64, width: f64, height: f64, radius: f64) -> Vec<Segment> {
    let (right, bottom) = (x + width, y + height);
    if radius <= 0.0 {
        return vec![
            Segment::MoveTo { x, y },
            Segment::LineTo { x: right, y },
            Segment::LineTo {
                x: right,
                y: bottom,
            },
            Segment::LineTo { x, y: bottom },
            Segment::Close,
        ];
    }
    let (rx, ry) = (radius.min(width / 2.0), radius.min(height / 2.0));
    let corner = |x, y| Segment::ArcTo {
        rx,
        ry,
        x_axis_rotation: 0.0,
        large_arc: false,
        sweep: true,
        x,
        y,
    };
    vec![
        Segment::MoveTo { x: x + rx, y },
        Segment::LineTo { x: right - rx, y },
        corner(right, y + ry),
        Segment::LineTo {
            x: right,
            y: bottom - ry,
        },
        corner(right - rx, bottom),
        Segment::LineTo {
            x: x + rx,
            y: bottom,
        },
        corner(x, bottom - ry),
        Segment::LineTo { x, y: y + ry },
        corner(x + rx, y),
        Segment::Close,
    ]
}

/// `None` when there is nothing to draw.
pub(super) fn path_of(segments: &[Segment]) -> Option<Path> {
    let mut path = PathBuilder::new();
    let mut at = (0.0, 0.0);
    let mut start = at;
    for segment in segments {
        match *segment {
            Segment::MoveTo { x, y } => {
                path.move_to(x as f32, y as f32);
                at = (x, y);
                start = at;
            }
            Segment::LineTo { x, y } => {
                path.line_to(x as f32, y as f32);
                at = (x, y);
            }
            Segment::ArcTo {
                rx,
                ry,
                x_axis_rotation,
                large_arc,
                sweep,
                x,
                y,
            } => {
                arc_to(
                    &mut path,
                    at,
                    (x, y),
                    (rx, ry),
                    x_axis_rotation,
                    large_arc,
                    sweep,
                );
                at = (x, y);
            }
            Segment::Close => {
                path.close();
                at = start;
            }
        }
    }
    path.finish()
}

/// The SVG arc as cubics of at most a quarter turn, following the endpoint-to-centre
/// conversion of the SVG specification.
fn arc_to(
    path: &mut PathBuilder,
    from: (f64, f64),
    to: (f64, f64),
    radii: (f64, f64),
    degrees: f64,
    large_arc: bool,
    sweep: bool,
) {
    let (mut rx, mut ry) = (radii.0.abs(), radii.1.abs());
    if rx == 0.0 || ry == 0.0 || from == to {
        path.line_to(to.0 as f32, to.1 as f32);
        return;
    }
    let (sin, cos) = degrees.to_radians().sin_cos();
    let (hx, hy) = ((from.0 - to.0) / 2.0, (from.1 - to.1) / 2.0);
    let (px, py) = (cos * hx + sin * hy, -sin * hx + cos * hy);
    // Radii too short to reach the end point grow until they do.
    let reach = (px / rx).powi(2) + (py / ry).powi(2);
    if reach > 1.0 {
        rx *= reach.sqrt();
        ry *= reach.sqrt();
    }
    let below = (rx * py).powi(2) + (ry * px).powi(2);
    let side = if large_arc == sweep { -1.0 } else { 1.0 };
    let k = side * (((rx * ry).powi(2) - below) / below).max(0.0).sqrt();
    let (ux, uy) = (k * rx * py / ry, -k * ry * px / rx);
    let cx = cos * ux - sin * uy + (from.0 + to.0) / 2.0;
    let cy = sin * ux + cos * uy + (from.1 + to.1) / 2.0;
    let first = ((py - uy) / ry).atan2((px - ux) / rx);
    let mut turn = ((-py - uy) / ry).atan2((-px - ux) / rx) - first;
    if sweep && turn < 0.0 {
        turn += TAU;
    } else if !sweep && turn > 0.0 {
        turn -= TAU;
    }

    let pieces = (turn.abs() / FRAC_PI_2).ceil().max(1.0);
    let step = turn / pieces;
    let handle = 4.0 / 3.0 * (step / 4.0).tan();
    // A point of the unit circle, placed on the ellipse.
    let place = |x: f64, y: f64| {
        (
            (cx + cos * rx * x - sin * ry * y) as f32,
            (cy + sin * rx * x + cos * ry * y) as f32,
        )
    };
    for piece in 0..pieces as u32 {
        let a = first + step * f64::from(piece);
        let (sa, ca) = a.sin_cos();
        let (sb, cb) = (a + step).sin_cos();
        let c1 = place(ca - handle * sa, sa + handle * ca);
        let c2 = place(cb + handle * sb, sb - handle * cb);
        let end = place(cb, sb);
        path.cubic_to(c1.0, c1.1, c2.0, c2.1, end.0, end.1);
    }
}

/// SVG's default white space handling: line breaks and tabs count as spaces, runs of spaces as
/// one, and none are drawn at either end.
fn collapse_spaces(text: &str) -> String {
    text.split([' ', '\t', '\r', '\n'])
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// The characters a shaper draws, one glyph each: the zero width space and the soft hyphen are
/// hidden, and a base letter takes a following mark when the font has the two as one glyph.
fn shaped_characters(font: &FontRef<'_>, text: &str) -> Vec<char> {
    let composition = CanonicalCompositionBorrowed::new();
    let mut characters: Vec<char> = Vec::new();
    for character in collapse_spaces(text).chars() {
        if matches!(character, '\u{ad}' | '\u{200b}') {
            continue;
        }
        let composed = characters
            .last()
            .and_then(|&base| composition.compose(base, character))
            .filter(|&composed| font.glyph_id(composed).0 != 0);
        match (composed, characters.last_mut()) {
            (Some(composed), Some(last)) => *last = composed,
            _ => characters.push(character),
        }
    }
    characters
}

/// All the glyph outlines of one label as a single path, unhinted, with its baseline starting
/// at `x`, `y`. A character the font lacks draws the font's box.
pub(super) fn text_path(font: &FontRef<'_>, text: &str, x: f32, y: f32, size: f32) -> Option<Path> {
    // The SVG font size is the em, not ab_glyph's ascent-to-descent `PxScale`.
    let scale = size / font.units_per_em()?;
    let mut path = PathBuilder::new();
    let mut pen = 0.0;
    let mut previous: Option<GlyphId> = None;
    for character in shaped_characters(font, text) {
        let glyph = font.glyph_id(character);
        if let Some(previous) = previous {
            pen += font.kern_unscaled(previous, glyph);
        }
        if let Some(outline) = font.outline(glyph) {
            let place = |p: Point| (x + (pen + p.x) * scale, y - p.y * scale);
            add_contours(&mut path, &outline.curves, place);
        }
        pen += font.h_advance_unscaled(glyph);
        previous = Some(glyph);
    }
    path.finish()
}

/// ab_glyph lists a glyph's curves without saying where a contour ends: it ends where the next
/// curve starts somewhere else. Each has to be closed for the halo to have a join there.
fn add_contours(
    path: &mut PathBuilder,
    curves: &[OutlineCurve],
    place: impl Fn(Point) -> (f32, f32),
) {
    let mut end: Option<Point> = None;
    for curve in curves {
        let start = match *curve {
            OutlineCurve::Line(start, _)
            | OutlineCurve::Quad(start, ..)
            | OutlineCurve::Cubic(start, ..) => start,
        };
        if end != Some(start) {
            if end.is_some() {
                path.close();
            }
            let (x, y) = place(start);
            path.move_to(x, y);
        }
        end = Some(match *curve {
            OutlineCurve::Line(_, to) => {
                let (x, y) = place(to);
                path.line_to(x, y);
                to
            }
            OutlineCurve::Quad(_, control, to) => {
                let (c, p) = (place(control), place(to));
                path.quad_to(c.0, c.1, p.0, p.1);
                to
            }
            OutlineCurve::Cubic(_, first, second, to) => {
                let (a, b, p) = (place(first), place(second), place(to));
                path.cubic_to(a.0, a.1, b.0, b.1, p.0, p.1);
                to
            }
        });
    }
    if end.is_some() {
        path.close();
    }
}
