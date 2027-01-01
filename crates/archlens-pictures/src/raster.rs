//! Draws a picture's recorded shapes to a PNG that looks like the one today's `renderSvgToPng`
//! makes of its SVG.

mod paths;

use ab_glyph::FontRef;
use tiny_skia::{
    FillRule, FilterQuality, Path, Pattern, Pixmap, SpreadMode, StrokeDash, Transform,
};

use crate::BUNDLED_FONT_BYTES;
use crate::draw::{
    HATCH_ANGLE, HATCH_COLOR, HATCH_LINE, HATCH_STROKE_WIDTH, HATCH_TILE, Paint, RenderedPicture,
    Rotation, Segment, Shape, Stroke,
};

// @topic png-canvas-raster
/// The PNG is 8-bit RGBA at the SVG's own size.
pub fn render_svg_to_png(picture: &RenderedPicture) -> Result<Vec<u8>, String> {
    let font = FontRef::try_from_slice(BUNDLED_FONT_BYTES).map_err(|e| e.to_string())?;
    let side = &picture.picture.sidecar;
    let (width, height) = (side.width as u32, side.height as u32);
    let mut pixmap = new_pixmap(width, height)?;
    let tile = hatch_tile()?;

    for shape in &picture.shapes {
        match shape {
            Shape::Rect {
                x,
                y,
                width,
                height,
                rx,
                fill,
                stroke,
            } => {
                // SVG draws nothing for an empty rectangle, its outline included.
                if *width > 0.0 && *height > 0.0 {
                    let path = paths::path_of(&paths::rect_segments(*x, *y, *width, *height, *rx));
                    draw(&mut pixmap, &tile, path, *fill, stroke.as_ref())?;
                }
            }
            Shape::Line {
                x1,
                y1,
                x2,
                y2,
                stroke,
            } => {
                let path = paths::path_of(&[
                    Segment::MoveTo { x: *x1, y: *y1 },
                    Segment::LineTo { x: *x2, y: *y2 },
                ]);
                draw(&mut pixmap, &tile, path, None, Some(stroke))?;
            }
            Shape::Path {
                segments,
                fill,
                stroke,
            } => draw(
                &mut pixmap,
                &tile,
                paths::path_of(segments),
                *fill,
                stroke.as_ref(),
            )?,
            Shape::Text {
                text,
                x,
                y,
                size,
                fill,
                halo,
                rotate,
            } => {
                let Some(path) = paths::text_path(&font, text, *x as f32, *y as f32, *size as f32)
                else {
                    continue;
                };
                let transform = rotate.map_or_else(Transform::identity, rotation);
                // The whole run is stroked before any of it is filled, so no letter's halo
                // cuts into its neighbour.
                if let Some(halo) = halo {
                    stroke_path(&mut pixmap, &path, halo, transform)?;
                }
                pixmap.fill_path(&path, &solid(fill)?, FillRule::Winding, transform, None);
            }
        }
    }
    // The canvas background is opaque, so the premultiplied pixels are also the straight ones.
    encode_png(&pixmap)
}

fn new_pixmap(width: u32, height: u32) -> Result<Pixmap, String> {
    Pixmap::new(width, height).ok_or_else(|| format!("Cannot draw a {width}x{height} picture"))
}

fn encode_png(pixmap: &Pixmap) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut encoder = png::Encoder::new(&mut out, pixmap.width(), pixmap.height());
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
    writer
        .write_image_data(pixmap.data())
        .map_err(|e| e.to_string())?;
    writer.finish().map_err(|e| e.to_string())?;
    Ok(out)
}

fn solid(color: &str) -> Result<tiny_skia::Paint<'static>, String> {
    let rgb = color
        .strip_prefix('#')
        .filter(|hex| hex.len() == 6)
        .and_then(|hex| u32::from_str_radix(hex, 16).ok())
        .ok_or_else(|| format!("Cannot draw the colour {color}"))?;
    let [_, r, g, b] = rgb.to_be_bytes();
    let mut paint = tiny_skia::Paint::default();
    paint.set_color_rgba8(r, g, b, 255);
    Ok(paint)
}

/// One cell of the hatch: the rotated, repeated and resampled copies of it are what today's
/// PNG shows, which drawing the diagonal lines directly would not reproduce.
fn hatch_tile() -> Result<Pixmap, String> {
    let mut tile = new_pixmap(HATCH_TILE as u32, HATCH_TILE as u32)?;
    let [x1, y1, x2, y2] = HATCH_LINE;
    let line = paths::path_of(&[
        Segment::MoveTo { x: x1, y: y1 },
        Segment::LineTo { x: x2, y: y2 },
    ]);
    if let Some(line) = line {
        let stroke = Stroke {
            color: HATCH_COLOR,
            width: HATCH_STROKE_WIDTH,
            dash: Vec::new(),
        };
        stroke_path(&mut tile, &line, &stroke, Transform::identity())?;
    }
    Ok(tile)
}

fn draw(
    pixmap: &mut Pixmap,
    tile: &Pixmap,
    path: Option<Path>,
    fill: Option<Paint>,
    stroke: Option<&Stroke>,
) -> Result<(), String> {
    let Some(path) = path else {
        return Ok(());
    };
    if let Some(fill) = fill {
        let paint = match fill {
            Paint::Color(color) => solid(color)?,
            Paint::Hatch => tiny_skia::Paint {
                shader: Pattern::new(
                    tile.as_ref(),
                    SpreadMode::Repeat,
                    FilterQuality::Bicubic,
                    1.0,
                    Transform::from_rotate(HATCH_ANGLE as f32),
                ),
                ..Default::default()
            },
        };
        pixmap.fill_path(
            &path,
            &paint,
            FillRule::Winding,
            Transform::identity(),
            None,
        );
    }
    if let Some(stroke) = stroke {
        stroke_path(pixmap, &path, stroke, Transform::identity())?;
    }
    Ok(())
}

fn stroke_path(
    pixmap: &mut Pixmap,
    path: &Path,
    stroke: &Stroke,
    transform: Transform,
) -> Result<(), String> {
    // A zero width means no stroke in SVG and a hairline in tiny-skia.
    if stroke.width <= 0.0 {
        return Ok(());
    }
    let dash = stroke.dash.iter().map(|&n| n as f32).collect();
    let pen = tiny_skia::Stroke {
        width: stroke.width as f32,
        dash: StrokeDash::new(dash, 0.0),
        ..Default::default()
    };
    pixmap.stroke_path(path, &solid(stroke.color)?, &pen, transform, None);
    Ok(())
}

fn rotation(r: Rotation) -> Transform {
    Transform::from_rotate_at(r.degrees as f32, r.cx as f32, r.cy as f32)
}

#[cfg(test)]
mod tests;
