use super::{Plot, run};
use crate::picture::{TextClass, advance};
use archlens_report_model::sections::{
    ReportTimings, TextAnchor, TimeTextRun, TimeTickGeometry, format_duration,
};

/// The ticks, with a label on those that fit: both ends first, then the rest from the left.
pub(super) fn layout_ticks(
    timings: &ReportTimings,
    plot: &Plot,
    grid: (f64, f64),
    axis_y: f64,
) -> Vec<TimeTickGeometry> {
    let items: Vec<(f64, f64, String)> = timings
        .ticks_us
        .iter()
        .map(|&us| {
            let x = plot.x + 1.0f64.min(0.0f64.max(us / plot.axis_max_us)) * plot.width;
            (us, x, format_duration(us, timings.unit))
        })
        .collect();
    // (anchor, left, right, width)
    let tick_box = |i: usize| -> (TextAnchor, f64, f64, f64) {
        let (_, x, text) = &items[i];
        let (x, w) = (*x, advance(TextClass::Ref, text));
        if i == 0 {
            (TextAnchor::Start, x, x + w, w)
        } else if i == items.len() - 1 || x + w / 2.0 > plot.x + plot.width + 2.0 {
            (TextAnchor::End, x - w, x, w)
        } else {
            (TextAnchor::Middle, x - w / 2.0, x + w / 2.0, w)
        }
    };
    let mut shown = vec![false; items.len()];
    let mut taken: Vec<(f64, f64)> = Vec::new();
    let last = (items.len() > 1).then(|| items.len() - 1);
    let order = (0..items.len().min(1))
        .chain(last)
        .chain(1..items.len().saturating_sub(1));
    for i in order {
        let (_, left, right, _) = tick_box(i);
        if taken
            .iter()
            .any(|&(a, b)| left - 8.0 < b && a < right + 8.0)
        {
            continue;
        }
        taken.push((left, right));
        shown[i] = true;
    }
    items
        .iter()
        .enumerate()
        .map(|(i, (us, x, text))| {
            let label = shown[i].then(|| {
                let (anchor, _, _, w) = tick_box(i);
                TimeTextRun {
                    anchor: Some(anchor),
                    muted: Some(true),
                    ..run(text, TextClass::Ref, *x, axis_y + 18.0, w)
                }
            });
            TimeTickGeometry {
                us: *us,
                x: *x,
                grid_top: grid.0,
                grid_bottom: grid.1,
                label,
            }
        })
        .collect()
}
