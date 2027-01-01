use crate::draw::RenderedPicture;
use crate::model::SidecarTrack;
use crate::render::{
    COLORS, Canvas, LegendPart, M, RectOpts, bar, header, label_width, largest, round_n, row_bands,
    row_label, row_rules,
};
use archlens_core::LIGHT;
use archlens_drawing::Paint;

use super::types::{CoverageFacts, CoverageRevisionStatus};

// @topic svg-diagram-drawing
pub fn render_coverage_board(facts: &CoverageFacts) -> RenderedPicture {
    let size = 13.0;
    let rh = 17.0;
    let tw = 215.0;
    let gap = 22.0;
    let mut c = Canvas::new(size);
    let rows = &facts.rows;
    let n = rows.len();
    let lab_w = label_width(rows.iter().map(|r| r.label.as_str()), size);
    let x0 = round_n(M + lab_w + 10.0, 1);
    let y0 = M + size + 10.0;
    let bottom = y0 + n as f64 * rh;
    let tracks = facts.tracks.len() as f64;
    let right = x0 + tracks * tw + f64::max(0.0, tracks - 1.0) * gap;

    row_bands(&mut c, n, y0, rh, right - M);
    row_rules(&mut c, n, y0, rh, x0, right);

    let mut tracks_meta = Vec::new();
    for (ti, tr) in facts.tracks.iter().enumerate() {
        let tx = round_n(x0 + ti as f64 * (tw + gap), 1);
        let key = tr.key.as_str();
        let color = match key {
            "lines" => Some(COLORS.neutral),
            "untestedLines" => Some(COLORS.cat_a),
            "coldBranches" => Some(COLORS.cat_b),
            "churn" => Some(COLORS.cat_c),
            _ => None,
        };
        let values: Vec<u64> = rows
            .iter()
            .map(|r| match key {
                "lines" => r.lines,
                "untestedLines" => r.untested_lines,
                "coldBranches" => r.cold_branches,
                "churn" => r.churn,
                _ => 0,
            })
            .collect();
        let mx = largest(values.iter().copied());
        header(&mut c, &tr.label, tx, M + size);
        c.line([tx, y0], [tx, bottom], LIGHT.ink_muted, 1.0, None);
        c.line([tx + tw, y0], [tx + tw, bottom], LIGHT.untouched, 1.0, None);
        tracks_meta.push(SidecarTrack {
            key: tr.key.clone(),
            label: tr.label.clone(),
            spine: None,
            x0: Some(tx),
            dir: None,
            width: tw,
            max: mx,
            scale: tr.scale.clone(),
        });

        for (k, (r, &val)) in rows.iter().zip(&values).enumerate() {
            if val != 0 && mx > 0.0 {
                let share = val as f64 / mx;
                let frac = if tr.scale == "sqrt" {
                    share.sqrt()
                } else {
                    share
                };
                let opts = RectOpts {
                    fill: color.map(Paint::Color),
                    mark: bar(key, &r.label),
                    xd: Some(3),
                    ..Default::default()
                };
                c.rect(tx, y0 + k as f64 * rh + 3.0, frac * tw, rh - 6.0, opts);
            }
        }
    }

    for (k, r) in rows.iter().enumerate() {
        let y = y0 + k as f64 * rh;
        row_label(&mut c, &r.label, y, rh, y + rh - 4.0);
    }

    c.side.tracks = tracks_meta;
    let y = bottom + 10.0 + size;
    use LegendPart::{Swatch, Text};
    let end = if facts.coverage_missing {
        c.legend(
            y,
            &[
                Swatch(COLORS.neutral),
                Text("production lines (sqrt)"),
                Swatch(COLORS.cat_c),
                Text("recent churn (linear); coverage missing; rows sorted by lines"),
            ],
        )
    } else {
        let churn = if facts.coverage_revision_status == CoverageRevisionStatus::Unchecked {
            "recent churn (linear); rows sorted by lines; coverage revision unchecked"
        } else {
            "recent churn (linear); rows sorted by lines"
        };
        c.legend(
            y,
            &[
                Swatch(COLORS.neutral),
                Text("production lines (sqrt)"),
                Swatch(COLORS.cat_a),
                Text("zero-hit file lines (sqrt)"),
                Swatch(COLORS.cat_b),
                Text("cold tested branches (sqrt)"),
                Swatch(COLORS.cat_c),
                Text(churn),
            ],
        )
    };
    c.finish(right.max(end) + M, y + 6.0)
}
