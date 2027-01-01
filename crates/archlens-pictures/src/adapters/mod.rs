//! Project the drawing in paint order. Rows, tracks and matrix scales describe
//! the layout. Only painted rectangles and labels supply their measured boxes.

use std::fmt::Write;

use archlens_core::js::number_to_string as num;
use archlens_drawing::{Coordinate, Drawing, Element, Label, Mark, Path, Rect, escape_xml};

use crate::draw::{
    HATCH_ANGLE, HATCH_COLOR, HATCH_LINE, HATCH_STROKE_WIDTH, HATCH_TILE, Paint, RenderedPicture,
    Rotation, Segment, Shape, Stroke,
};
use crate::font::FONT_FAMILY;
use crate::model::{PictureRenderResult, PictureSidecar, SidecarMark, SidecarText};

pub(crate) fn render(drawing: Drawing, mut sidecar: PictureSidecar) -> RenderedPicture {
    let Drawing {
        width,
        height,
        background,
        layers,
    } = drawing;
    sidecar.width = width;
    sidecar.height = height;
    let (ws, hs) = (num(width), num(height));
    let mut svg = format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="{ws}" height="{hs}" viewBox="0 0 {ws} {hs}" font-family="{FONT_FAMILY}"><defs>"#
    );
    if layers.hatch {
        let [x1, y1, x2, y2] = HATCH_LINE;
        write!(svg, r#"<pattern id="hatch" width="{HATCH_TILE}" height="{HATCH_TILE}" patternUnits="userSpaceOnUse" patternTransform="rotate({HATCH_ANGLE})"><line x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}" stroke="{HATCH_COLOR}" stroke-width="{HATCH_STROKE_WIDTH}"/></pattern>"#).unwrap();
    }
    write!(
        svg,
        r#"</defs><rect width="{ws}" height="{hs}" fill="{background}"/>"#
    )
    .unwrap();
    let mut shapes = vec![Shape::Rect {
        x: 0.0,
        y: 0.0,
        width,
        height,
        rx: 0.0,
        fill: Some(Paint::Color(background)),
        stroke: None,
    }];
    for element in layers.body {
        match element {
            Element::Rect(rect) => shapes.push(rectangle(&mut svg, &mut sidecar, *rect)),
            Element::Line { points, stroke } => shapes.push(line(&mut svg, points, stroke)),
            Element::Paths(paths) => shapes.extend(paths.into_iter().map(|p| path(&mut svg, p))),
        }
        svg.push('\n');
    }
    for label in layers.labels {
        shapes.push(text(&mut svg, &mut sidecar, label));
        svg.push('\n');
    }
    if svg.ends_with('\n') {
        svg.pop();
    }
    svg.push_str("</svg>");
    RenderedPicture {
        picture: PictureRenderResult { svg, sidecar },
        shapes,
    }
}

fn paint(fill: Option<Paint>) -> &'static str {
    match fill {
        None => "none",
        Some(Paint::Color(color)) => color,
        Some(Paint::Hatch) => "url(#hatch)",
    }
}

fn rectangle(svg: &mut String, side: &mut PictureSidecar, rect: Rect) -> Shape {
    let fill = paint(rect.fill);
    let stroke = rect.stroke.unwrap_or("none");
    let rx = rect
        .radius
        .map_or_else(String::new, |r| format!(r#" rx="{}""#, num(r)));
    let tag = match (&rect.mark, &rect.submark) {
        (Some(mark), _) => format!(r#" data-mark="{}""#, mark.kind),
        (None, Some(submark)) => format!(r#" data-submark="{}""#, submark.kind),
        (None, None) => String::new(),
    };
    write!(svg, r#"<rect x="{}" y="{}" width="{}" height="{}"{rx} fill="{fill}" stroke="{stroke}" stroke-width="{}"{tag}/>"#,
        rect.x.printed, rect.y.printed, rect.width.printed, rect.height.printed, num(rect.stroke_width)).unwrap();
    let placed = |mark: Mark| SidecarMark {
        kind: mark.kind,
        track: mark.track,
        folder: mark.folder,
        area: mark.area,
        total_units: mark.total_units,
        r#box: [
            rect.x.bound,
            rect.y.bound,
            rect.width.bound,
            rect.height.bound,
        ],
        fill: fill.to_string(),
        stroke: stroke.to_string(),
    };
    side.marks.extend(rect.mark.map(placed));
    side.submarks.extend(rect.submark.map(placed));
    Shape::Rect {
        x: rect.x.raster,
        y: rect.y.raster,
        width: rect.width.raster,
        height: rect.height.raster,
        rx: rect.radius.unwrap_or(0.0),
        fill: rect.fill,
        stroke: rect.stroke.map(|color| Stroke {
            color,
            width: rect.stroke_width,
            dash: Vec::new(),
        }),
    }
}

fn line(svg: &mut String, points: [Coordinate; 4], stroke: Stroke) -> Shape {
    let [x1, y1, x2, y2] = points;
    write!(
        svg,
        r#"<line x1="{}" y1="{}" x2="{}" y2="{}" stroke="{}" stroke-width="{}""#,
        x1.printed,
        y1.printed,
        x2.printed,
        y2.printed,
        stroke.color,
        num(stroke.width)
    )
    .unwrap();
    if !stroke.dash.is_empty() {
        let dash = stroke
            .dash
            .iter()
            .copied()
            .map(num)
            .collect::<Vec<_>>()
            .join(" ");
        write!(svg, r#" stroke-dasharray="{dash}""#).unwrap();
    }
    svg.push_str("/>");
    Shape::Line {
        x1: x1.raster,
        y1: y1.raster,
        x2: x2.raster,
        y2: y2.raster,
        stroke,
    }
}

fn path(svg: &mut String, path: Path) -> Shape {
    svg.push_str(r#"<path d=""#);
    let mut segments = Vec::with_capacity(path.segments.len());
    for segment in path.segments {
        if !segments.is_empty() {
            svg.push(' ');
        }
        segments.push(match segment {
            Segment::MoveTo { x, y } => {
                write!(svg, "M {} {}", x.printed, y.printed).unwrap();
                Segment::MoveTo {
                    x: x.raster,
                    y: y.raster,
                }
            }
            Segment::LineTo { x, y } => {
                write!(svg, "L {} {}", x.printed, y.printed).unwrap();
                Segment::LineTo {
                    x: x.raster,
                    y: y.raster,
                }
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
                write!(
                    svg,
                    "A {rx} {ry} {x_axis_rotation} {} {} {} {}",
                    u8::from(large_arc),
                    u8::from(sweep),
                    x.printed,
                    y.printed
                )
                .unwrap();
                Segment::ArcTo {
                    rx,
                    ry,
                    x_axis_rotation,
                    large_arc,
                    sweep,
                    x: x.raster,
                    y: y.raster,
                }
            }
            Segment::Close => {
                svg.push('Z');
                Segment::Close
            }
        });
    }
    write!(svg, r#"" fill="{}""#, paint(path.fill)).unwrap();
    if let Some(stroke) = &path.stroke {
        write!(
            svg,
            r#" stroke="{}" stroke-width="{}""#,
            stroke.color,
            num(stroke.width)
        )
        .unwrap();
    }
    if let Some(flag) = path.flag {
        write!(svg, r#" data-flag="{flag}""#).unwrap();
    }
    svg.push_str("/>");
    Shape::Path {
        segments,
        fill: path.fill,
        stroke: path.stroke,
    }
}

fn text(svg: &mut String, side: &mut PictureSidecar, label: Label) -> Shape {
    let Label {
        text,
        role,
        x,
        y,
        size,
        fill,
        halo,
        rotation,
        bounds,
    } = label;
    write!(
        svg,
        r#"<text x="{}" y="{}" font-size="{}" fill="{fill}""#,
        x.printed,
        y.printed,
        num(size)
    )
    .unwrap();
    if let Some(stroke) = &halo {
        write!(
            svg,
            r#" stroke="{}" stroke-width="{}" paint-order="stroke""#,
            stroke.color,
            num(stroke.width)
        )
        .unwrap();
    }
    if let Some(angle) = rotation {
        write!(
            svg,
            r#" transform="rotate({angle} {} {})""#,
            x.printed, y.printed
        )
        .unwrap();
    }
    let escaped = escape_xml(&text);
    write!(svg, r#" data-role="{role}">{escaped}</text>"#).unwrap();
    side.texts.push(SidecarText {
        text: text.clone(),
        role,
        x: x.bound,
        y: y.bound,
        size,
        rotate: rotation.is_some(),
        r#box: bounds,
    });
    Shape::Text {
        text,
        x: x.raster,
        y: y.raster,
        size,
        fill,
        halo,
        rotate: rotation.map(|degrees| Rotation {
            degrees,
            cx: x.raster,
            cy: y.raster,
        }),
    }
}
