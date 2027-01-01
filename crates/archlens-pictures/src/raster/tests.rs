use super::render_svg_to_png;
use crate::draw::{Paint, RenderedPicture, Shape};
use crate::model::{PictureRenderResult, PictureSidecar};

/// The red, green and blue bytes of `shapes` drawn over white, row by row.
fn pixels(width: u32, height: u32, shapes: Vec<Shape>) -> Vec<[u8; 3]> {
    let background = Shape::Rect {
        x: 0.0,
        y: 0.0,
        width: f64::from(width),
        height: f64::from(height),
        rx: 0.0,
        fill: Some(Paint::Color("#ffffff")),
        stroke: None,
    };
    let picture = RenderedPicture {
        picture: PictureRenderResult {
            svg: String::new(),
            sidecar: PictureSidecar {
                width: f64::from(width),
                height: f64::from(height),
                ..Default::default()
            },
        },
        shapes: [vec![background], shapes].concat(),
    };
    let png = render_svg_to_png(&picture).unwrap();
    let mut reader = png::Decoder::new(std::io::Cursor::new(png))
        .read_info()
        .unwrap();
    let mut data = vec![0; reader.output_buffer_size().unwrap()];
    reader.next_frame(&mut data).unwrap();
    data.as_chunks::<4>()
        .0
        .iter()
        .map(|p| [p[0], p[1], p[2]])
        .collect()
}

#[test]
fn hatch_is_resampled_like_the_svg_pattern() {
    let hatched = Shape::Rect {
        x: 0.0,
        y: 0.0,
        width: 12.0,
        height: 1.0,
        rx: 0.0,
        fill: Some(Paint::Hatch),
        stroke: None,
    };
    // The red bytes of the same row in the PNG of today's renderer.
    let expected = [218, 250, 255, 255, 252, 220, 228, 255, 255, 255, 242, 215];
    let row = pixels(12, 1, vec![hatched]);
    for (x, (pixel, red)) in row.iter().zip(expected).enumerate() {
        assert!(pixel[0].abs_diff(red) <= 2, "column {x}: {pixel:?}");
    }
}

#[test]
fn marks_compose_and_hidden_characters_draw_nothing() {
    let label = |text: &str| {
        let shape = Shape::Text {
            text: text.to_string(),
            x: 4.0,
            y: 22.0,
            size: 20.0,
            fill: "#000000",
            halo: None,
            rotate: None,
        };
        pixels(80, 30, vec![shape])
    };
    assert_eq!(label("e\u{301}a\u{200b}b\u{ad}"), label("\u{e9}ab"));
}

#[test]
fn text_is_kerned_at_em_size_with_svg_white_space() {
    let label = Shape::Text {
        text: "  AVAVAVAVAV \t  AVAVAVAVAV ".to_string(),
        x: 10.0,
        y: 22.0,
        size: 20.0,
        fill: "#000000",
        halo: None,
        rotate: None,
    };
    let drawn = pixels(400, 30, vec![label]);
    let inked: Vec<usize> = drawn
        .iter()
        .enumerate()
        .filter(|(_, pixel)| pixel[0] < 128)
        .map(|(i, _)| i % 400)
        .collect();
    let (first, last) = (inked.iter().min(), inked.iter().max());
    // Today's renderer inks columns 10 to 253.
    assert!(first.is_some_and(|&x| x.abs_diff(10) <= 1), "{first:?}");
    assert!(last.is_some_and(|&x| x.abs_diff(253) <= 1), "{last:?}");
}
