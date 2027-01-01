use archlens_core::js::{math_round, number_to_string};
use archlens_drawing::{Coordinate, Drawing, Element, Label, Layers, Paint, Rect};
use archlens_report_model::model::{BarPicture, BarRow};
use unicode_width::UnicodeWidthStr;

use super::footer::footer_note;
use super::format::{format_compare_spec, formatted_compare_text, formatted_value};
use crate::picture::{TextClass, advance, picture_font};
use crate::query_limits::format_bar_limits;

const BAR_MAX: f64 = 420.0;
const ROW_HEIGHT: f64 = 24.0;
const MARGIN: f64 = 16.0;

pub(super) fn explanation(picture: &BarPicture) -> Option<&'static str> {
    (picture.value.rsplit('.').next() == Some("churnAfterAddLines")).then_some(
        "Lines changed after a file reached this branch. Work done inside a merged branch counts as part of the addition. A move Git does not recognize as a rename is counted as a new file. For files without a history row, later changes are unknown. Measuring them requires a recorded addition in the selected history and usable Git line counts. Each bar adds up lines added and removed across later commits. Current length counts lines in the captured head.",
    )
}

pub(super) fn missing_value(picture: &BarPicture) -> String {
    format!(
        "No finite value for {} ({}) in {} {}.",
        picture.value,
        picture.unit,
        picture.not_measured.len(),
        if picture.not_measured.len() == 1 {
            "row"
        } else {
            "rows"
        }
    )
}

pub(super) fn gap_summary(family: &str, count: usize) -> String {
    format!("{family}: {count} items not measured")
}

pub(super) fn row_text_line(picture: &BarPicture, row: &BarRow) -> String {
    let primary = formatted_value(row, &picture.unit);
    let mut line = match (&picture.compare, &row.compare) {
        (Some(compare), Some(value)) => {
            format!(
                "{}\t{primary}\t{}",
                row.label,
                formatted_compare_text(picture, value, compare)
            )
        }
        (Some(_), None) => format!("{}\t{primary}\tnot measured", row.label),
        (None, _) => format!("{}\t{primary}", row.label),
    };
    if let Some(highlight) = row.highlight.as_deref() {
        line.push_str(&format!("\t[{highlight}]"));
    }
    line
}

fn coordinate(n: f64) -> Coordinate {
    Coordinate::new(number_to_string(n), math_round(n))
}

fn label_width(text: &str) -> f64 {
    // Ref uses a monospace font. Measure display cells before XML escaping.
    if text.is_ascii() {
        advance(TextClass::Ref, text)
    } else {
        advance(TextClass::Ref, &" ".repeat(text.width()))
    }
}

fn label(text: String, x: f64, y: f64) -> Label {
    let size = f64::from(picture_font(TextClass::Ref).size);
    Label {
        bounds: [x, y - size, x + label_width(&text), y + size * 0.25],
        text,
        role: "t-ref".into(),
        x: coordinate(x),
        y: coordinate(y),
        size,
        fill: "var(--al-ink-muted)",
        halo: None,
        rotation: None,
    }
}

// @topic svg-diagram-drawing
pub fn layout_bar_picture(picture: &BarPicture) -> Drawing {
    let mut layers = Layers::default();
    let mut max = 0.0_f64;
    let mut bar_x = MARGIN;
    for (index, row) in picture.rows.iter().enumerate() {
        let y = 28.0 + index as f64 * ROW_HEIGHT;
        let path = label(row.label.clone(), MARGIN, y + 9.0);
        bar_x = bar_x.max(path.bounds[2] + 8.0);
        max = max.max(row.value.abs());
        layers.labels.push(path);
    }
    let value_x = bar_x + BAR_MAX + MARGIN;
    let mut right = value_x;
    for (index, row) in picture.rows.iter().enumerate() {
        let baseline = layers.labels[index].y.raster;
        let width = if max == 0.0 {
            1.0
        } else {
            (row.value.abs() / max * BAR_MAX).max(1.0)
        };
        layers.body.push(Element::Rect(Box::new(Rect {
            x: coordinate(bar_x),
            y: coordinate(baseline - 9.0),
            width: coordinate(width),
            height: coordinate(12.0),
            radius: Some(2.0),
            fill: Some(Paint::Color("var(--al-heat-mid)")),
            stroke: Some("var(--al-line)"),
            stroke_width: 1.0,
            mark: None,
            submark: None,
        })));
        let value = label(formatted_value(row, &picture.unit), value_x, baseline);
        right = right.max(value.bounds[2]);
        layers.labels.push(value);
    }
    Drawing {
        width: right + MARGIN,
        height: (56.0 + picture.rows.len() as f64 * ROW_HEIGHT).max(72.0),
        background: "transparent",
        layers,
    }
}

pub(super) fn render_bar_picture_text(picture: &BarPicture) -> String {
    let mut lines = vec![
        picture
            .title
            .clone()
            .unwrap_or_else(|| "Query bars".to_string()),
    ];
    if let Some(lead) = picture.lead.as_deref() {
        lines.push(lead.to_string());
    }
    lines.push(format!("Query: {}", picture.query));
    lines.push(format!("Value: {} ({})", picture.value, picture.unit));
    if let Some(compare) = picture.compare.as_ref() {
        lines.push(format!("Compare: {}", format_compare_spec(compare)));
    }
    if let Some(note) = explanation(picture) {
        lines.push(note.to_string());
    }
    lines.push(
        if picture.rows.is_empty() {
            "No measured rows"
        } else {
            "Bars:"
        }
        .to_string(),
    );
    lines.extend(picture.rows.iter().map(|row| row_text_line(picture, row)));
    if !picture.not_measured.is_empty() {
        lines.push(missing_value(picture));
        lines.extend(
            picture
                .not_measured
                .iter()
                .map(|label| format!("{label}\tnot measured")),
        );
    }
    if !picture.gaps.is_empty() {
        lines.push("Unmeasured by family:".to_string());
        lines.extend(
            picture
                .gaps
                .iter()
                .map(|(family, count)| gap_summary(family, *count)),
        );
    }
    if let Some(note) = footer_note(picture) {
        lines.push(note);
    }
    if !picture.limits.is_empty() {
        lines.push("Query gaps:".to_string());
        lines.extend(format_bar_limits(picture));
    }
    lines.join("\n")
}
