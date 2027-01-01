use super::{BAR_H, BAR_PAD_X, Plot, cautioned, font_size, run, text_width};
use crate::picture::{Point, Rect, TextClass, advance, wrap};
use archlens_report_model::records::TimingUnit;
use archlens_report_model::sections::{
    ReportTimingBar, ReportTimingSide, ReportTimingTrack, TimeBarGeometry, TimeBarKind,
    TimeTextRun, format_duration,
};

const SUBROW_GAP: f64 = 6.0;
const STACK_ROW_H: f64 = 17.0;
const MIN_BAR_W: f64 = 2.0;

fn bar_heat(dur_us: f64, max_measured_dur_us: f64) -> TimeBarKind {
    if max_measured_dur_us <= 0.0 {
        return TimeBarKind::HeatLow;
    }
    let ratio = dur_us / max_measured_dur_us;
    if ratio >= 0.6 {
        TimeBarKind::HeatHigh
    } else if ratio >= 0.2 {
        TimeBarKind::HeatMid
    } else {
        TimeBarKind::HeatLow
    }
}

fn bar_label(bar: &ReportTimingBar, unit: TimingUnit) -> (String, bool) {
    let dur = format_duration(bar.dur_us, unit);
    let name = bar.name.to_ascii_lowercase();
    let says_so = name.contains("not measured") || name.contains("unmeasured");
    let note = if bar.unmeasured && !says_so {
        " (not measured)"
    } else {
        ""
    };
    (
        format!("{} · {dur}{note}", bar.name),
        bar.resolution_us.is_some(),
    )
}

#[derive(Clone, Copy, PartialEq)]
enum Placement {
    Inside,
    Beside,
    Above,
}

struct PlacedBar<'a> {
    bar: &'a ReportTimingBar,
    x: f64,
    w: f64,
}

struct BarItem<'a> {
    placed: PlacedBar<'a>,
    placement: Placement,
    lines: Vec<String>,
    caution_prefix: bool,
    label_x: f64,
    above_start_row: usize,
    block_w: f64,
}

/// One sub-row of a track: bars that do not overlap, and where their labels went.
#[derive(Default)]
struct SubRow<'a> {
    /// (left, right) of every bar.
    bars: Vec<(f64, f64)>,
    above_rows: Vec<Vec<(f64, f64)>>,
    beside: Vec<(f64, f64)>,
    items: Vec<BarItem<'a>>,
}

fn pack_rows<'a>(
    bars: &'a [ReportTimingBar],
    plot: &Plot,
) -> (Vec<SubRow<'a>>, Vec<(usize, PlacedBar<'a>)>) {
    let mut rows: Vec<SubRow<'a>> = Vec::new();
    let mut placed: Vec<(usize, PlacedBar<'a>)> = Vec::new();
    for bar in bars {
        let raw_w = (bar.dur_us / plot.axis_max_us) * plot.width;
        let w = if raw_w < MIN_BAR_W { MIN_BAR_W } else { raw_w };
        let mut x = plot.x + (bar.start_us / plot.axis_max_us) * plot.width;
        if x + w > plot.x + plot.width {
            x = plot.x.max(plot.x + plot.width - w);
        }
        let row = rows
            .iter()
            .position(|r| {
                !r.bars
                    .iter()
                    .any(|&(left, end)| x < end + 2.0 && left < x + w + 2.0)
            })
            .unwrap_or_else(|| {
                rows.push(SubRow::default());
                rows.len() - 1
            });
        rows[row].bars.push((x, x + w));
        placed.push((row, PlacedBar { bar, x, w }));
    }
    if rows.is_empty() {
        rows.push(SubRow::default());
    }
    (rows, placed)
}

fn place_labels<'a>(
    rows: &mut [SubRow<'a>],
    placed: Vec<(usize, PlacedBar<'a>)>,
    unit: TimingUnit,
    plot: &Plot,
) {
    let max_wrap_w = 120.0f64.max(plot.width.min((plot.width * 0.72).floor()));
    for (row, pb) in placed {
        let row = &mut rows[row];
        let (text, caution_prefix) = bar_label(pb.bar, unit);
        let full_w = text_width(TextClass::Label, &text, caution_prefix);
        if full_w + 2.0 * BAR_PAD_X <= pb.w {
            row.items.push(BarItem {
                label_x: pb.x + BAR_PAD_X,
                placed: pb,
                placement: Placement::Inside,
                lines: vec![text],
                caution_prefix,
                above_start_row: 0,
                block_w: full_w,
            });
            continue;
        }
        let beside_x = pb.x + pb.w + BAR_PAD_X;
        let beside_end = beside_x + full_w;
        let hits_bar = row.bars.iter().any(|&(left, end)| {
            ((left - pb.x).abs() > 0.01 || (end - (pb.x + pb.w)).abs() > 0.01)
                && pb.x + pb.w - 0.5 < end
                && left < beside_end + 2.0
        });
        let hits_beside = row
            .beside
            .iter()
            .any(|&(a, b)| beside_x - 2.0 < b && a < beside_end + 2.0);
        if beside_end <= plot.x + plot.width && !hits_bar && !hits_beside {
            row.beside.push((beside_x - 2.0, beside_end + 2.0));
            row.items.push(BarItem {
                label_x: beside_x,
                placed: pb,
                placement: Placement::Beside,
                lines: vec![text],
                caution_prefix,
                above_start_row: 0,
                block_w: full_w,
            });
            continue;
        }
        let prefixed = if caution_prefix {
            format!("! {text}")
        } else {
            text
        };
        let lines = wrap(&prefixed, TextClass::Label, max_wrap_w);
        let block_w = lines
            .iter()
            .map(|t| advance(TextClass::Label, t))
            .fold(f64::NEG_INFINITY, f64::max);
        let label_x = plot.x.max(pb.x.min(plot.x + plot.width - block_w));
        let span = (label_x - 4.0, label_x + block_w + 4.0);
        let mut start_row = 0;
        while !(start_row..start_row + lines.len()).all(|i| {
            row.above_rows
                .get(i)
                .is_none_or(|r| !r.iter().any(|&(a, b)| span.0 < b && a < span.1))
        }) {
            start_row += 1;
        }
        if row.above_rows.len() < start_row + lines.len() {
            row.above_rows.resize(start_row + lines.len(), Vec::new());
        }
        for r in &mut row.above_rows[start_row..start_row + lines.len()] {
            r.push(span);
        }
        row.items.push(BarItem {
            placed: pb,
            placement: Placement::Above,
            lines,
            caution_prefix,
            label_x,
            above_start_row: start_row,
            block_w,
        });
    }
}

/// Puts bars that would overlap on separate sub-rows, then places each label inside its bar,
/// beside it, or stacked above.
fn sub_rows<'a>(bars: &'a [ReportTimingBar], unit: TimingUnit, plot: &Plot) -> Vec<SubRow<'a>> {
    let (mut rows, placed) = pack_rows(bars, plot);
    place_labels(&mut rows, placed, unit, plot);
    rows
}

/// The label lines of a bar at `bar_y`, and the leader down to it from a label stacked above.
fn bar_lines(
    item: &BarItem<'_>,
    bar_y: f64,
    plot: &Plot,
) -> (Vec<TimeTextRun>, Option<[Point; 2]>) {
    let cls = TextClass::Label;
    if item.placement != Placement::Above {
        let y = bar_y + BAR_H / 2.0 + font_size(cls) * 0.35;
        let line = TimeTextRun {
            caution_prefix: item.caution_prefix.then_some(true),
            ..run(&item.lines[0], cls, item.label_x, y, item.block_w)
        };
        return (vec![line], None);
    }
    let bottom_baseline = bar_y - 6.0;
    let lines = item
        .lines
        .iter()
        .enumerate()
        .map(|(i, line)| {
            let row_from_bottom = item.above_start_row + (item.lines.len() - 1 - i);
            let y = bottom_baseline - row_from_bottom as f64 * STACK_ROW_H;
            cautioned(line, i == 0 && item.caution_prefix, cls, item.label_x, y)
        })
        .collect();
    let lo = (item.label_x + 2.0).min(item.label_x + item.block_w / 2.0);
    let hi = (item.label_x + item.block_w - 2.0).max(item.label_x + item.block_w / 2.0);
    let middle = item.placed.x + item.placed.w / 2.0;
    let x = (plot.x + 1.0).max(hi.min(lo.max(middle)));
    let bottom_row_y = bottom_baseline - item.above_start_row as f64 * STACK_ROW_H + 3.0;
    let leader = (bar_y - bottom_row_y >= 2.0)
        .then_some([Point { x, y: bar_y }, Point { x, y: bottom_row_y }]);
    (lines, leader)
}

pub(super) fn layout_bars(
    track: &ReportTimingTrack,
    side: &ReportTimingSide,
    unit: TimingUnit,
    plot: &Plot,
    content_top: f64,
    max_measured_dur_us: f64,
) -> (Vec<TimeBarGeometry>, f64) {
    let mut sub_y = content_top;
    let mut bars = Vec::new();
    for row in sub_rows(&track.bars, unit, plot) {
        let above_h = if row.above_rows.is_empty() {
            0.0
        } else {
            row.above_rows.len() as f64 * STACK_ROW_H + 4.0
        };
        let bar_y = sub_y + above_h;
        for item in &row.items {
            let bar = item.placed.bar;
            let (lines, leader) = bar_lines(item, bar_y, plot);
            let kind = if bar.unmeasured {
                TimeBarKind::Unmeasured
            } else {
                bar_heat(bar.dur_us, max_measured_dur_us)
            };
            let note = if bar.unmeasured {
                " (not measured)"
            } else {
                ""
            };
            bars.push(TimeBarGeometry {
                bar: Some(bar.clone()),
                track_id: track.id.clone(),
                side: side.side,
                kind,
                rect: Rect {
                    x: item.placed.x,
                    y: bar_y,
                    w: item.placed.w,
                    h: BAR_H,
                },
                panel_id: bar.panel_id.clone(),
                lines,
                leader,
                aria_label: format!(
                    "{} {} {}: {}{note}",
                    side.label,
                    track.label,
                    bar.name,
                    format_duration(bar.dur_us, unit)
                ),
            });
        }
        sub_y = bar_y + BAR_H + SUBROW_GAP;
    }
    let bars_bottom = sub_y - SUBROW_GAP;

    (bars, bars_bottom)
}
