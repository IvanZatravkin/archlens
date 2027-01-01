use crate::draw::RenderedPicture;
use crate::facts::cmp_str;
use crate::font::measure_text;
use crate::model::SidecarTrack;
use crate::render::{
    COLORS, Canvas, LegendPart, M, RectOpts, TextOpts, bar, fixed, folder_mark, header,
    label_width, largest, round_n, row_bands, row_label, row_rules, solid,
};
use archlens_core::LIGHT;
use archlens_core::js::to_lower_case;
use archlens_drawing::{Element, Paint, Path, Segment};

use super::types::{LinkChangesFacts, LinkFolderFact};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Flag {
    Cycle,
    Upward,
}

const FLAG_SIZE: f64 = 13.0;
// The bundled Liberation Sans has no U+21BB, so the cycle arrow is drawn as a path before the word.
const CYCLE_GLYPH_W: f64 = 12.0;

fn flag_word(flag: Flag) -> &'static str {
    match flag {
        Flag::Cycle => "cycle",
        Flag::Upward => "\u{2191} upward",
    }
}

fn flag_width(flag: Flag, size: f64) -> f64 {
    let glyph = if flag == Flag::Cycle {
        CYCLE_GLYPH_W + 2.0
    } else {
        0.0
    };
    glyph + measure_text(flag_word(flag), size)
}

/// Draws "↻ cycle" or "↑ upward" in ink with a canvas halo, baseline at y; returns the right edge.
fn draw_flag(c: &mut Canvas, flag: Flag, x: f64, y: f64) -> f64 {
    let mut tx = x;
    if flag == Flag::Cycle {
        let cx = x + 5.0;
        let cy = y - 4.0;
        let (start_x, start_y) = (fixed(cx + 4.0, 1), fixed(cy, 1));
        let (end_x, end_y) = (fixed(cx, 1), fixed(cy - 4.0, 1));
        let (back, top) = (fixed(cx - 0.5, 1), fixed(cy - 6.5, 1));
        let tip = fixed(cx + 2.5, 1);
        let bottom = fixed(cy - 1.5, 1);
        c.layers.body.push(Element::Paths(vec![
            Path {
                flag: Some("cycle"),
                segments: vec![
                    Segment::MoveTo {
                        x: start_x,
                        y: start_y,
                    },
                    Segment::ArcTo {
                        rx: 4.0,
                        ry: 4.0,
                        x_axis_rotation: 0.0,
                        large_arc: true,
                        sweep: true,
                        x: end_x,
                        y: end_y.clone(),
                    },
                ],
                fill: None,
                stroke: Some(solid(LIGHT.ink, 1.4)),
            },
            Path {
                flag: None,
                segments: vec![
                    Segment::MoveTo {
                        x: back.clone(),
                        y: top,
                    },
                    Segment::LineTo { x: tip, y: end_y },
                    Segment::LineTo { x: back, y: bottom },
                    Segment::Close,
                ],
                fill: Some(Paint::Color(LIGHT.ink)),
                stroke: None,
            },
        ]));
        tx += CYCLE_GLYPH_W + 2.0;
    }
    let opts = TextOpts {
        halo: true,
        size: Some(FLAG_SIZE),
        ..Default::default()
    };
    c.text(flag_word(flag), tx, y, "flag", opts)
}

fn draw_removed_links(
    c: &mut Canvas,
    r: &LinkFolderFact,
    yb: f64,
    bh: f64,
    spine_l: f64,
    mx_cut: f64,
    cut_w: f64,
) {
    let w_tot = (r.removed as f64 / mx_cut).sqrt() * cut_w;
    let opts = RectOpts {
        fill: Some(Paint::Color(COLORS.removed)),
        mark: bar("removed", &r.label),
        xd: Some(3),
        ..Default::default()
    };
    c.rect(spine_l - w_tot, yb, w_tot, bh, opts);
    if r.removed_type != 0 {
        let wt = w_tot * (r.removed_type as f64 / r.removed as f64);
        let opts = RectOpts {
            fill: Some(Paint::Color(LIGHT.canvas)),
            stroke: Some(COLORS.removed),
            submark: folder_mark("removedType", &r.label),
            xd: Some(3),
            ..Default::default()
        };
        c.rect(spine_l - w_tot, yb, wt, bh, opts);
    }
}

fn draw_added_links(
    c: &mut Canvas,
    r: &LinkFolderFact,
    yb: f64,
    bh: f64,
    spine_r: f64,
    mx_add: f64,
    add_w: f64,
) {
    let w_tot = (r.added as f64 / mx_add).sqrt() * add_w;
    let opts = RectOpts {
        fill: Some(Paint::Color(COLORS.added)),
        mark: bar("added", &r.label),
        xd: Some(3),
        ..Default::default()
    };
    c.rect(spine_r, yb, w_tot, bh, opts);
    if r.added_type != 0 {
        let wt = w_tot * (r.added_type as f64 / r.added as f64);
        let opts = RectOpts {
            fill: Some(Paint::Color(LIGHT.canvas)),
            stroke: Some(COLORS.added),
            submark: folder_mark("addedType", &r.label),
            xd: Some(3),
            ..Default::default()
        };
        c.rect(spine_r + w_tot - wt, yb, wt, bh, opts);
    }
}

// @topic svg-diagram-drawing
pub fn render_link_changes_butterfly(facts: &LinkChangesFacts) -> RenderedPicture {
    let size = 13.0;
    let rh = 17.0;
    let mut c = Canvas::new(size);
    let mut rows: Vec<_> = facts.folders.iter().collect();
    rows.sort_by(|a, b| {
        b.total_changed
            .cmp(&a.total_changed)
            .then_with(|| b.added.cmp(&a.added))
            .then_with(|| cmp_str(&to_lower_case(&a.label), &to_lower_case(&b.label)))
    });
    let n = rows.len();
    let lab_w = label_width(rows.iter().map(|r| r.label.as_str()), size);
    let x0 = round_n(M + lab_w + 10.0, 1);
    let y0 = M + size + 10.0;
    let bottom = y0 + n as f64 * rh;

    let cut_w = 270.0;
    let spine_gap = 6.0;
    let add_w = 330.0;
    let mod_gap = 22.0;
    let mod_w = 175.0;
    let spine_l = x0 + cut_w;
    let spine_r = spine_l + spine_gap;
    let mod_x0 = spine_r + add_w + mod_gap;
    let right = mod_x0 + mod_w;

    row_bands(&mut c, n, y0, rh, right - M);
    row_rules(&mut c, n, y0, rh, x0, right);

    let mx_cut = largest(rows.iter().map(|r| r.removed));
    let mx_add = largest(rows.iter().map(|r| r.added));
    let mx_mod = largest(rows.iter().map(|r| r.modified));

    let cut_x = spine_l - measure_text("cut links", size);
    header(&mut c, "cut links", cut_x, M + size);
    header(&mut c, "added links", spine_r, M + size);
    header(&mut c, "modified links", mod_x0, M + size);

    c.line([x0, y0], [x0, bottom], LIGHT.untouched, 1.0, None);
    c.line([spine_l, y0], [spine_l, bottom], LIGHT.ink_muted, 1.2, None);
    c.line([spine_r, y0], [spine_r, bottom], LIGHT.ink_muted, 1.2, None);
    let add_end = spine_r + add_w;
    c.line([add_end, y0], [add_end, bottom], LIGHT.untouched, 1.0, None);
    c.line([mod_x0, y0], [mod_x0, bottom], LIGHT.ink_muted, 1.2, None);
    let mod_end = mod_x0 + mod_w;
    c.line([mod_end, y0], [mod_end, bottom], LIGHT.untouched, 1.0, None);

    for (k, r) in rows.iter().enumerate() {
        let y = y0 + k as f64 * rh;
        let yb = y + 3.0;
        let bh = rh - 6.0;
        row_label(&mut c, &r.label, y, rh, y + rh - 4.0);

        if r.removed != 0 {
            draw_removed_links(&mut c, r, yb, bh, spine_l, mx_cut, cut_w);
        }
        if r.added != 0 {
            draw_added_links(&mut c, r, yb, bh, spine_r, mx_add, add_w);
            let incident: Vec<_> = facts
                .pairs
                .iter()
                .filter(|p| p.src == r.label || p.dst == r.label)
                .collect();
            let mut flags = Vec::new();
            if incident.iter().any(|p| p.new_cycle) {
                flags.push(Flag::Cycle);
            }
            if incident.iter().any(|p| p.upward && p.added_runtime > 0) {
                flags.push(Flag::Upward);
            }
            let mut fx = spine_r + add_w - 3.0;
            for &flag in flags.iter().rev() {
                fx -= flag_width(flag, FLAG_SIZE);
                draw_flag(&mut c, flag, fx, y + rh - 4.0);
                fx -= 6.0;
            }
        }
        if r.modified != 0 {
            let w_tot = (r.modified as f64 / mx_mod).sqrt() * mod_w;
            let opts = RectOpts {
                fill: Some(Paint::Color(COLORS.modified)),
                mark: bar("modified", &r.label),
                xd: Some(3),
                ..Default::default()
            };
            c.rect(mod_x0, yb, w_tot, bh, opts);
        }
    }

    let track =
        |key: &str, label: &str, spine: f64, dir: &str, width: f64, max: f64| SidecarTrack {
            key: key.to_string(),
            label: label.to_string(),
            spine: Some(spine),
            x0: None,
            dir: Some(dir.to_string()),
            width,
            max,
            scale: "sqrt".to_string(),
        };
    c.side.tracks = vec![
        track("removed", "cut links", spine_l, "left", cut_w, mx_cut),
        track("added", "added links", spine_r, "right", add_w, mx_add),
        track("modified", "modified links", mod_x0, "right", mod_w, mx_mod),
    ];
    let y = bottom + 10.0 + size;
    use LegendPart::{Frame, Swatch, Symbol, Text};
    let end = c.legend(
        y,
        &[
            Swatch(COLORS.removed),
            Text("cut runtime"),
            Frame(COLORS.removed),
            Text("cut type"),
            Swatch(COLORS.added),
            Text("added runtime"),
            Frame(COLORS.added),
            Text("added type"),
            Symbol(|c, x, y| draw_flag(c, Flag::Cycle, x, y)),
            Symbol(|c, x, y| draw_flag(c, Flag::Upward, x, y)),
            Text("added links close a cycle or point upward"),
            Swatch(COLORS.modified),
            Text("modified; sqrt tracks"),
        ],
    );
    c.finish(right.max(end) + M, y + 6.0)
}
