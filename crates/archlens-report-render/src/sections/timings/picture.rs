//! Port of `src/report/time-picture.ts`.

use crate::picture::{Point, Rect, TextClass, advance, picture_font, wrap};
use archlens_report_model::records::{InputRevisionStatus, TimingUnit};
use archlens_report_model::sections::{
    ReportTimingSide, ReportTimingTrack, TextAnchor, TimeBarGeometry, TimeBarKind,
    TimeInstantGeometry, TimeTextRun, TimeTrackGeometry, format_duration,
};

mod ticks;
mod tracks;
mod widths;

pub use widths::layout_time_picture;

const PAD: f64 = 12.0;
const IN_PAD: f64 = 8.0;
const LABEL_COL_W: f64 = 148.0;
const PLOT_GAP: f64 = 12.0;
const RIGHT_PAD: f64 = 18.0;
const BAR_H: f64 = 24.0;
const BAR_PAD_X: f64 = 6.0;
const TRACK_PAD_Y: f64 = 8.0;
const INSTANT_ROW_H: f64 = 18.0;
const LINE: f64 = 1.35;

fn provenance(side: &ReportTimingSide, unit: TimingUnit) -> (String, bool) {
    let mismatch = side.revision_status == InputRevisionStatus::Mismatch;
    let detail = side
        .revision_detail
        .as_deref()
        .filter(|detail| !detail.is_empty())
        .filter(|_| mismatch)
        .map_or_else(String::new, |d| format!(" ({d})"));
    let missing = side
        .missing_reason
        .as_deref()
        .is_some_and(|reason| !reason.is_empty());
    let mut parts = vec![
        format!(
            "source: {}",
            side.source_path.as_deref().unwrap_or("missing")
        ),
        format!("rev: {}{detail}", side.revision_status.as_str()),
    ];
    if missing {
        parts.push("not measured".to_string());
    }
    if let Some(resolution) = side.resolution_us {
        parts.push(format!("poll: {}", format_duration(resolution, unit)));
    }
    let caution = side.revision_status != InputRevisionStatus::Matched
        || side.resolution_us.is_some()
        || side.source_path.as_deref().is_none_or(str::is_empty)
        || missing;
    (parts.join(" · "), caution)
}

fn text_width(cls: TextClass, text: &str, caution_prefix: bool) -> f64 {
    if caution_prefix {
        advance(cls, &format!("! {text}"))
    } else {
        advance(cls, text)
    }
}

fn font_size(cls: TextClass) -> f64 {
    f64::from(picture_font(cls).size)
}

fn line_height(cls: TextClass) -> f64 {
    font_size(cls) * LINE
}

fn run(text: &str, cls: TextClass, x: f64, y: f64, w: f64) -> TimeTextRun {
    TimeTextRun {
        text: text.to_string(),
        cls,
        x,
        y,
        w,
        anchor: None,
        caution_prefix: None,
        muted: None,
    }
}

/// A line that may start with the caution mark, which is drawn apart from its text.
fn cautioned(line: &str, may_have_prefix: bool, cls: TextClass, x: f64, y: f64) -> TimeTextRun {
    let clean = line.strip_prefix("! ").filter(|_| may_have_prefix);
    let text = clean.unwrap_or(line);
    TimeTextRun {
        caution_prefix: clean.map(|_| true),
        ..run(text, cls, x, y, text_width(cls, text, clean.is_some()))
    }
}

pub(super) struct Plot {
    x: f64,
    width: f64,
    axis_max_us: f64,
}

fn track_label_lines(
    label: &[String],
    caveat: &[String],
    x: f64,
    start_y: f64,
) -> Vec<TimeTextRun> {
    let mut out = Vec::new();
    let mut y = start_y;
    for line in label {
        let w = advance(TextClass::Sub, line);
        out.push(run(
            line,
            TextClass::Sub,
            x,
            y + font_size(TextClass::Sub),
            w,
        ));
        y += line_height(TextClass::Sub);
    }
    for (i, line) in caveat.iter().enumerate() {
        let baseline = y + font_size(TextClass::Ref);
        out.push(TimeTextRun {
            muted: Some(true),
            ..cautioned(line, i == 0, TextClass::Ref, x, baseline)
        });
        y += line_height(TextClass::Ref);
    }
    out
}

fn track_frame(top: f64, header_w: f64, height: f64) -> Rect {
    Rect {
        x: PAD,
        y: top,
        w: header_w,
        h: height,
    }
}

struct MissingTrackLayout {
    top: f64,
    header_w: f64,
    content_top: f64,
    left_h: f64,
    label_lines: Vec<TimeTextRun>,
}

fn missing_track(
    track: &ReportTimingTrack,
    side: &ReportTimingSide,
    plot: &Plot,
    layout: MissingTrackLayout,
) -> (TimeTrackGeometry, f64) {
    let message = "not measured";
    let text_y = layout.content_top + BAR_H / 2.0 + font_size(TextClass::Label) * 0.35;
    let bar = TimeBarGeometry {
        bar: None,
        track_id: track.id.clone(),
        side: side.side,
        kind: TimeBarKind::Missing,
        rect: Rect {
            x: plot.x,
            y: layout.content_top,
            w: plot.width,
            h: BAR_H,
        },
        panel_id: track.panel_id.clone(),
        lines: vec![run(
            message,
            TextClass::Label,
            plot.x + BAR_PAD_X + 2.0,
            text_y,
            advance(TextClass::Label, message),
        )],
        leader: None,
        aria_label: format!("{} {}: not measured", side.label, track.label),
    };
    let geometry = TimeTrackGeometry {
        track: track.clone(),
        side: side.side,
        frame: track_frame(
            layout.top,
            layout.header_w,
            layout.left_h.max(BAR_H) + 2.0 * TRACK_PAD_Y,
        ),
        label_lines: layout.label_lines,
        bars: vec![bar],
        instants: Vec::new(),
    };
    (geometry, layout.content_top + BAR_H)
}

fn layout_instants(
    track: &ReportTimingTrack,
    side: &ReportTimingSide,
    plot: &Plot,
    bars_bottom: f64,
    unit: TimingUnit,
) -> (Vec<TimeInstantGeometry>, f64) {
    // Instant markers go below the bars, so drop lines never cross the labels above them. Each
    // keeps its measured x for the line; clustered glyphs are staggered downwards.
    let mut instants = Vec::new();
    let mut rows: Vec<Vec<f64>> = Vec::new();
    for instant in &track.instants {
        let raw_x = plot.x + (instant.at_us / plot.axis_max_us) * plot.width;
        let line_x = plot.x.max((plot.x + plot.width).min(raw_x));
        let cx = (plot.x + 6.0).max((plot.x + plot.width - 6.0).min(raw_x));
        let row = rows
            .iter()
            .position(|xs| !xs.iter().any(|&prev| (cx - prev).abs() < 16.0))
            .unwrap_or_else(|| {
                rows.push(Vec::new());
                rows.len() - 1
            });
        rows[row].push(cx);
        let cy = bars_bottom + row as f64 * INSTANT_ROW_H + INSTANT_ROW_H / 2.0 + 2.0;
        let glyph = "⟲";
        let text_y = cy + font_size(TextClass::Label) * 0.35;
        let width = advance(TextClass::Label, glyph);
        instants.push(TimeInstantGeometry {
            instant: instant.clone(),
            line_x,
            point: Point { x: cx, y: cy },
            line_top: bars_bottom,
            line_bottom: cy - 5.0,
            text: TimeTextRun {
                anchor: Some(TextAnchor::Middle),
                ..run(glyph, TextClass::Label, cx, text_y, width)
            },
            panel_id: instant.panel_id.clone(),
            aria_label: format!(
                "{} {} {} at {}",
                side.label,
                track.label,
                instant.name,
                format_duration(instant.at_us, unit)
            ),
        });
    }
    let content_bottom = bars_bottom + rows.len() as f64 * INSTANT_ROW_H;
    (instants, content_bottom)
}

pub(super) fn layout_track(
    track: &ReportTimingTrack,
    side: &ReportTimingSide,
    unit: TimingUnit,
    plot: &Plot,
    top: f64,
    max_measured_dur_us: f64,
    header_w: f64,
) -> (TimeTrackGeometry, f64) {
    let label = wrap(&track.label, TextClass::Sub, LABEL_COL_W - IN_PAD);
    let max_resolution = track
        .instants
        .iter()
        .filter_map(|i| i.resolution_us)
        .chain(track.bars.iter().filter_map(|b| b.resolution_us))
        .reduce(f64::max);
    let caveat = max_resolution.map_or_else(Vec::new, |us| {
        let text = format!("! poll {}", format_duration(us, unit));
        wrap(&text, TextClass::Ref, LABEL_COL_W - IN_PAD)
    });
    let left_h = label.len() as f64 * line_height(TextClass::Sub)
        + caveat.len() as f64 * line_height(TextClass::Ref);
    let content_top = top + TRACK_PAD_Y;
    let label_lines = track_label_lines(&label, &caveat, PAD + IN_PAD, content_top);
    if track.missing {
        return missing_track(
            track,
            side,
            plot,
            MissingTrackLayout {
                top,
                header_w,
                content_top,
                left_h,
                label_lines,
            },
        );
    }

    let (bars, bars_bottom) =
        tracks::layout_bars(track, side, unit, plot, content_top, max_measured_dur_us);
    let (instants, content_bottom) = layout_instants(track, side, plot, bars_bottom, unit);
    let geometry = TimeTrackGeometry {
        track: track.clone(),
        side: side.side,
        frame: track_frame(
            top,
            header_w,
            left_h.max(content_bottom - content_top) + 2.0 * TRACK_PAD_Y,
        ),
        label_lines,
        bars,
        instants,
    };
    (geometry, content_bottom)
}

#[cfg(test)]
mod tests;
