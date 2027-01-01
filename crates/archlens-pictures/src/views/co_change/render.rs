use crate::draw::RenderedPicture;
use crate::model::{SidecarCol, SidecarRow};
use crate::render::{
    COLORS, Canvas, LegendPart, M, RectOpts, TextOpts, folder_mark, kind_mark, label_width,
    largest, round_n, row_bands,
};
use archlens_core::LIGHT;
use archlens_drawing::Paint;
use indexmap::IndexMap;

use super::types::CoChangeFacts;

// @topic visual-color-tokens
pub struct GreySteps {
    pub a: &'static str,
    pub b: &'static str,
    pub c: &'static str,
    pub d: &'static str,
}

pub const GREY_STEPS: GreySteps = GreySteps {
    a: LIGHT.untouched,
    b: LIGHT.line,
    c: LIGHT.ink_muted,
    d: LIGHT.ink,
};

// @topic svg-diagram-drawing
pub fn render_co_change_matrix(facts: &CoChangeFacts) -> Result<RenderedPicture, String> {
    let size = 13.0;
    let cell = 16.0;
    let mut c = Canvas::new(size);
    let rows = &facts.folders;
    let n = rows.len();
    let at: IndexMap<&str, usize> = rows
        .iter()
        .enumerate()
        .map(|(k, r)| (r.label.as_str(), k))
        .collect();
    let lab_w = label_width(rows.iter().map(|r| r.label.as_str()), size);
    let x0 = round_n(M + lab_w + 8.0, 1);
    let y0 = x0;
    let side = n as f64 * cell;
    let bx0 = round_n(x0 + side + 14.0, 1);
    let max_act = largest(rows.iter().map(|r| r.active_commits));
    let bw = f64::max(162.0, max_act * 6.0);

    c.layers.hatch = true;

    let banded = bx0 + bw - M;
    row_bands(&mut c, n, y0, cell, banded);
    for k in 0..=n {
        let fifth = k % 5 == 0;
        let col = if fifth {
            LIGHT.untouched
        } else {
            LIGHT.surface
        };
        let step = k as f64 * cell;
        c.line([x0 + step, y0], [x0 + step, y0 + side], col, 1.0, None);
        let from = if fifth { M } else { x0 };
        let to = if fifth { bx0 + bw } else { x0 + side };
        c.line([from, y0 + step], [to, y0 + step], col, 1.0, None);
    }
    for k in 0..n {
        let step = k as f64 * cell;
        let opts = RectOpts {
            fill: Some(Paint::Hatch),
            ..Default::default()
        };
        c.rect(
            x0 + step + 1.0,
            y0 + step + 1.0,
            cell - 2.0,
            cell - 2.0,
            opts,
        );
    }

    draw_pairs_clusters_and_corals(&mut c, facts, &at, x0, y0, cell)?;

    let frame = RectOpts {
        stroke: Some(LIGHT.ink_muted),
        sw: Some(1.0),
        ..Default::default()
    };
    c.rect(x0, y0, side, side, frame);
    c.line([bx0, y0], [bx0, y0 + side], LIGHT.ink_muted, 1.0, None);
    c.line(
        [bx0 + bw, y0],
        [bx0 + bw, y0 + side],
        LIGHT.untouched,
        1.0,
        None,
    );
    c.text(
        "active commits",
        bx0,
        y0 - 8.0,
        "bar-header",
        TextOpts::default(),
    );

    let cols = draw_folder_labels_and_bars(&mut c, facts, x0, y0, bx0, bw, max_act);

    c.side.cols = Some(cols);
    c.side.x0 = Some(x0);
    c.side.y0 = Some(y0);
    c.side.cell = Some(cell);
    c.side.bx0 = Some(bx0);
    c.side.bw = Some(bw);
    c.side.max_active = Some(max_act);

    let y = y0 + side + 10.0 + size;
    use LegendPart::{Frame, Swatch, Text};
    let end = c.legend(
        y,
        &[
            Swatch(GREY_STEPS.a),
            Text("one"),
            Swatch(GREY_STEPS.b),
            Text("two or three"),
            Swatch(GREY_STEPS.c),
            Text("four or five"),
            Swatch(GREY_STEPS.d),
            Text("six or more shared commits;"),
            Frame(COLORS.cat_a),
            Text("six or more, no runtime link;"),
            Frame(LIGHT.ink),
            Text("Jaccard cluster"),
        ],
    );
    Ok(c.finish(f64::max(bx0 + bw, end) + M, y + 6.0))
}

fn draw_pairs_clusters_and_corals(
    c: &mut Canvas,
    facts: &CoChangeFacts,
    at: &IndexMap<&str, usize>,
    x0: f64,
    y0: f64,
    cell: f64,
) -> Result<(), String> {
    let mut corals: Vec<(f64, f64)> = Vec::new();
    let index = |label: &str| at.get(label).map_or(f64::NAN, |&k| k as f64);
    for p in &facts.pairs {
        let i = index(&p.a);
        let j = index(&p.b);
        let step = facts
            .steps
            .iter()
            .rfind(|s| p.cochange >= s.min)
            .ok_or("Cannot read properties of undefined (reading 'bucket')")?;
        let fill = match step.bucket.as_str() {
            "a" => Some(GREY_STEPS.a),
            "b" => Some(GREY_STEPS.b),
            "c" => Some(GREY_STEPS.c),
            "d" => Some(GREY_STEPS.d),
            _ => None,
        };
        let pad = if p.coral { 3.5 } else { 1.5 };
        for (r, col) in [(i, j), (j, i)] {
            let opts = RectOpts {
                fill: fill.map(Paint::Color),
                mark: kind_mark("cell"),
                xd: Some(1),
                ..Default::default()
            };
            c.rect(
                x0 + col * cell + pad,
                y0 + r * cell + pad,
                cell - 2.0 * pad,
                cell - 2.0 * pad,
                opts,
            );
            if p.coral {
                corals.push((r, col));
            }
        }
    }

    for cl in &facts.clusters {
        let s0 = cl.start as f64;
        let span = (cl.end as f64 - s0 + 1.0) * cell;
        let opts = RectOpts {
            stroke: Some(LIGHT.ink),
            sw: Some(2.0),
            mark: kind_mark("cluster"),
            xd: Some(1),
            ..Default::default()
        };
        c.rect(x0 + s0 * cell, y0 + s0 * cell, span, span, opts);
    }

    for (r, col) in corals {
        let opts = RectOpts {
            stroke: Some(COLORS.cat_a),
            sw: Some(2.4),
            mark: kind_mark("coral"),
            xd: Some(1),
            ..Default::default()
        };
        c.rect(
            x0 + col * cell + 1.5,
            y0 + r * cell + 1.5,
            cell - 3.0,
            cell - 3.0,
            opts,
        );
    }
    Ok(())
}

fn draw_folder_labels_and_bars(
    c: &mut Canvas,
    facts: &CoChangeFacts,
    x0: f64,
    y0: f64,
    bx0: f64,
    bw: f64,
    max_act: f64,
) -> Vec<SidecarCol> {
    let size = 13.0;
    let cell = 16.0;
    let mut cols = Vec::new();
    for (k, r) in facts.folders.iter().enumerate() {
        let step = k as f64 * cell;
        let label = r.label.as_str();
        c.text(
            label,
            M,
            y0 + step + cell - 3.5,
            "row-label",
            TextOpts::default(),
        );
        let rotated = TextOpts {
            rotate: true,
            ..Default::default()
        };
        c.text(
            label,
            x0 + step + cell / 2.0 + 0.28 * size,
            y0 - 6.0,
            "col-label",
            rotated,
        );
        c.side.rows.push(SidecarRow {
            label: label.to_string(),
            y: [y0 + step, cell],
        });
        cols.push(SidecarCol {
            label: label.to_string(),
            x: [x0 + step, cell],
        });
        if r.active_commits != 0 && max_act > 0.0 {
            let opts = RectOpts {
                fill: Some(Paint::Color(COLORS.neutral)),
                mark: folder_mark("marginal", label),
                xd: Some(3),
                ..Default::default()
            };
            c.rect(
                bx0,
                y0 + step + 3.0,
                (r.active_commits as f64 / max_act) * bw,
                cell - 6.0,
                opts,
            );
        }
    }
    cols
}
