use super::{
    IN_PAD, LABEL_COL_W, PAD, PLOT_GAP, Plot, RIGHT_PAD, TRACK_PAD_Y, cautioned, font_size,
    layout_track, line_height, provenance, run, ticks,
};
use crate::picture::{Rect, TextClass, advance, wrap};
use archlens_report_model::sections::{
    ReportTimingSide, ReportTimings, TextAnchor, TimeGroupGeometry, TimePictureGeometry,
    TimeTextRun,
};

const GROUP_GAP: f64 = 14.0;
const AXIS_H: f64 = 44.0;
const MAX_TIME_W: f64 = 960.0;
const MIN_TIME_W: f64 = 380.0;
const MAX_RATIO: f64 = 2.0;

fn layout_group(
    side: &ReportTimingSide,
    timings: &ReportTimings,
    plot: &Plot,
    group_top: f64,
    max_measured_dur_us: f64,
    header_w: f64,
) -> (TimeGroupGeometry, f64, f64, f64) {
    let mut cursor_y = group_top;
    let mut plot_top = f64::INFINITY;
    let mut plot_bottom = 0.0f64;
    let title = side
        .run
        .as_deref()
        .filter(|run| !run.is_empty())
        .map_or_else(|| side.label.clone(), |r| format!("{} · {r}", side.label));
    let (provenance, caution) = provenance(side, timings.unit);
    let provenance = if caution {
        format!("! {provenance}")
    } else {
        provenance
    };

    let mut header_lines = Vec::new();
    let mut y = group_top + IN_PAD;
    for line in wrap(&title, TextClass::Title, header_w - 2.0 * IN_PAD) {
        let baseline = y + font_size(TextClass::Title);
        let w = advance(TextClass::Title, &line);
        header_lines.push(run(&line, TextClass::Title, PAD + IN_PAD, baseline, w));
        y += line_height(TextClass::Title);
    }
    let lines = wrap(&provenance, TextClass::Ref, header_w - 2.0 * IN_PAD);
    for (n, line) in lines.iter().enumerate() {
        let baseline = y + font_size(TextClass::Ref);
        header_lines.push(TimeTextRun {
            muted: Some(true),
            ..cautioned(
                line,
                n == 0 && caution,
                TextClass::Ref,
                PAD + IN_PAD,
                baseline,
            )
        });
        y += line_height(TextClass::Ref);
    }
    let header = Rect {
        x: PAD,
        y: group_top,
        w: header_w,
        h: y - group_top + IN_PAD,
    };
    cursor_y += header.h;

    let mut track_geometries = Vec::new();
    for track in &side.tracks {
        let (geometry, bottom) = layout_track(
            track,
            side,
            timings.unit,
            plot,
            cursor_y,
            max_measured_dur_us,
            header_w,
        );
        plot_top = plot_top.min(cursor_y + TRACK_PAD_Y);
        plot_bottom = plot_bottom.max(bottom);
        cursor_y += geometry.frame.h;
        track_geometries.push(geometry);
    }
    let geometry = TimeGroupGeometry {
        side: side.clone(),
        frame: Rect {
            x: PAD,
            y: group_top,
            w: header_w,
            h: cursor_y - group_top,
        },
        header,
        header_lines,
        tracks: track_geometries,
    };
    (geometry, cursor_y, plot_top, plot_bottom)
}

fn compute_at_width(timings: &ReportTimings, width: f64) -> TimePictureGeometry {
    let plot = Plot {
        x: PAD + LABEL_COL_W + PLOT_GAP,
        width: 120.0f64.max(width - (PAD + LABEL_COL_W + PLOT_GAP) - RIGHT_PAD),
        axis_max_us: if timings.axis_max_us > 0.0 {
            timings.axis_max_us
        } else {
            1.0
        },
    };
    let sides = [&timings.base, &timings.head];
    let max_measured_dur_us = sides
        .iter()
        .flat_map(|s| &s.tracks)
        .flat_map(|t| &t.bars)
        .filter(|b| !b.unmeasured)
        .map(|b| b.dur_us)
        .reduce(f64::max)
        .unwrap_or(0.0);

    let mut cursor_y = PAD;
    let mut groups = Vec::new();
    let mut plot_top = f64::INFINITY;
    let mut plot_bottom = 0.0f64;
    let header_w = width - 2.0 * PAD;

    for (i, side) in sides.into_iter().enumerate() {
        if i > 0 {
            cursor_y += GROUP_GAP;
        }
        let (group, next_cursor_y, group_plot_top, group_plot_bottom) = layout_group(
            side,
            timings,
            &plot,
            cursor_y,
            max_measured_dur_us,
            header_w,
        );
        plot_top = plot_top.min(group_plot_top);
        plot_bottom = plot_bottom.max(group_plot_bottom);
        cursor_y = next_cursor_y;
        groups.push(group);
    }

    if !plot_top.is_finite() {
        plot_top = PAD;
    }
    if plot_bottom < plot_top {
        plot_bottom = cursor_y;
    }

    // Shared X-axis ticks and label below the last group.
    let axis_y = cursor_y + 8.0;
    let grid_top = groups
        .first()
        .and_then(|g| g.tracks.first())
        .map_or(plot_top, |t| t.frame.y);
    let ticks = ticks::layout_ticks(timings, &plot, (grid_top, cursor_y), axis_y);
    let wrapped = wrap(&timings.axis_label, TextClass::Caption, plot.width);
    let axis_label: Vec<TimeTextRun> = wrapped
        .iter()
        .enumerate()
        .map(|(i, line)| {
            let y = axis_y + 36.0 + i as f64 * line_height(TextClass::Caption);
            let w = advance(TextClass::Caption, line);
            TimeTextRun {
                anchor: Some(TextAnchor::Middle),
                muted: Some(true),
                ..run(line, TextClass::Caption, plot.x + plot.width / 2.0, y, w)
            }
        })
        .collect();
    let height =
        (axis_y + AXIS_H + (wrapped.len() as f64 - 1.0) * line_height(TextClass::Caption)).ceil();

    TimePictureGeometry {
        timings: timings.clone(),
        width,
        height,
        plot_x: plot.x,
        plot_width: plot.width,
        plot_top,
        plot_bottom,
        groups,
        ticks,
        axis_label,
    }
}

// @topic svg-diagram-drawing
/// Lays out the before/after time picture on one shared axis. The height follows from the tracks;
/// the width is chosen to keep `width <= 2 * height`.
pub fn layout_time_picture(timings: &ReportTimings) -> TimePictureGeometry {
    let width_for = |height: f64| MIN_TIME_W.max(MAX_TIME_W.min((MAX_RATIO * height).floor()));
    let first = compute_at_width(timings, 680.0);
    let second = compute_at_width(timings, width_for(first.height));
    if second.width <= MAX_RATIO * second.height {
        return second;
    }
    compute_at_width(timings, width_for(second.height))
}
