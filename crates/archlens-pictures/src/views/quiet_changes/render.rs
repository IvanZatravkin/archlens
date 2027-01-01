use crate::draw::RenderedPicture;
use crate::facts::cmp_str;
use crate::font::measure_text;
use crate::model::SidecarTrack;
use crate::render::{
    COLORS, Canvas, LegendPart, M, RectOpts, TextOpts, bar, folder_mark, header, label_width,
    largest, round_n, row_bands, row_label, row_rules,
};
use archlens_core::LIGHT;
use archlens_core::js::to_lower_case;
use archlens_drawing::{Mark, Paint};
use indexmap::IndexMap;

use super::types::{QuietChangesFacts, QuietFolderFact};

/// `r[key]` for a quiet-changes track or sub-track.
fn quiet_value(r: &QuietFolderFact, key: &str) -> u64 {
    match key {
        "decisionUnits" => r.decision_units,
        "gateThrowDefaultDeltas" => r.gate_throw_default_deltas,
        "writeDeltas" => r.write_deltas,
        "contractUnits" => r.contract_units,
        "quietUnits" => r.quiet_units,
        "removedExports" => r.removed_exports,
        _ => 0,
    }
}

// @topic svg-diagram-drawing
pub fn render_quiet_changes_board(facts: &QuietChangesFacts) -> RenderedPicture {
    let size = 13.0;
    let rh = 20.0;
    let tw = 205.0;
    let gap = 20.0;
    let mut c = Canvas::new(size);
    let rows = &facts.folders;
    let n = rows.len();
    let lab_w = label_width(rows.iter().map(|r| r.label.as_str()), size);
    let x0 = round_n(M + lab_w + 10.0, 1);
    let y0 = M + size + 10.0;
    let bottom = y0 + n as f64 * rh;
    let tracks = facts.tracks.len() as f64;
    let right = x0 + tracks * tw + (tracks - 1.0) * gap;

    row_bands(&mut c, n, y0, rh, right - M);
    row_rules(&mut c, n, y0, rh, x0, right);

    let base_color = |key: &str| match key {
        "decisionUnits" => Some(COLORS.cat_c),
        "gateThrowDefaultDeltas" => Some(COLORS.cat_a),
        "writeDeltas" => Some(COLORS.cat_b),
        "contractUnits" => Some(COLORS.neutral),
        _ => None,
    };
    let sub_color = |key: &str| match key {
        "quietUnits" => Some(COLORS.cat_a),
        "removedExports" => Some(COLORS.cat_c),
        _ => None,
    };

    let mut tmeta = Vec::new();
    for (ti, tr) in facts.tracks.iter().enumerate() {
        let tx = round_n(x0 + ti as f64 * (tw + gap), 1);
        let key = tr.key.as_str();
        let mx = largest(rows.iter().map(|r| quiet_value(r, key)));
        header(&mut c, &tr.label, tx, M + size);
        c.line([tx, y0], [tx, bottom], LIGHT.ink_muted, 1.0, None);
        c.line([tx + tw, y0], [tx + tw, bottom], LIGHT.untouched, 1.0, None);
        tmeta.push(SidecarTrack {
            key: tr.key.clone(),
            label: tr.label.clone(),
            spine: None,
            x0: Some(tx),
            dir: None,
            width: tw,
            max: mx,
            scale: tr.scale.clone(),
        });

        for (k, r) in rows.iter().enumerate() {
            let val = quiet_value(r, key);
            if val == 0 {
                continue;
            }
            let y = y0 + k as f64 * rh + 3.5;
            let bw = (val as f64 / mx).sqrt() * tw;
            let opts = RectOpts {
                fill: base_color(key).map(Paint::Color),
                mark: bar(key, &r.label),
                xd: Some(3),
                ..Default::default()
            };
            c.rect(tx, y, bw, rh - 7.0, opts);
            if let Some(sub) = tr.sub_key.as_deref() {
                let part = quiet_value(r, sub);
                if part != 0 {
                    let sw_px = bw * (part as f64 / val as f64);
                    let opts = RectOpts {
                        fill: sub_color(sub).map(Paint::Color),
                        submark: folder_mark(sub, &r.label),
                        xd: Some(3),
                        ..Default::default()
                    };
                    c.rect(tx, y, sw_px, rh - 7.0, opts);
                }
            }
        }
    }

    for (k, r) in rows.iter().enumerate() {
        let y = y0 + k as f64 * rh;
        row_label(&mut c, &r.label, y, rh, y + rh - 5.0);
    }

    c.side.tracks = tmeta;
    let y = bottom + 10.0 + size;
    use LegendPart::{Swatch, Text};
    let end = c.legend(
        y,
        &[
            Swatch(COLORS.cat_a),
            Text("quiet decision shifts or gate/throw deltas"),
            Swatch(COLORS.cat_b),
            Text("write deltas"),
            Swatch(COLORS.cat_c),
            Text("signature-changed shifts or removed exports"),
            Swatch(COLORS.neutral),
            Text("modified public APIs; sqrt tracks"),
        ],
    );
    c.finish(right.max(end) + M, y + 6.0)
}

// @topic rect-geometry
/// Boxes are `[x, y, width, height]`.
pub fn squarify(
    items: &[(&str, f64)],
    x: f64,
    y: f64,
    w: f64,
    h: f64,
) -> IndexMap<String, [f64; 4]> {
    let mut out = IndexMap::new();
    let total = items.iter().fold(0.0, |s, (_, wt)| s + wt);
    if items.is_empty() || total <= 0.0 {
        return out;
    }
    let norm: Vec<(&str, f64)> = items
        .iter()
        .map(|&(k, wt)| (k, (wt / total) * w * h))
        .collect();

    let worst = |row: &[(&str, f64)], side: f64| -> f64 {
        let s = row.iter().fold(0.0, |acc, (_, a)| acc + a);
        if side <= 0.0 || s <= 0.0 {
            return f64::INFINITY;
        }
        let mut mx = 0.0;
        for &(_, a) in row {
            if a > 0.0 {
                let r = f64::max((side * side * a) / (s * s), (s * s) / (side * side * a));
                if r > mx {
                    mx = r;
                }
            }
        }
        mx
    };

    let mut rem = norm.as_slice();
    let (mut rx, mut ry, mut rw, mut rh) = (x, y, w, h);
    while !rem.is_empty() {
        if rem.len() == 1 {
            out.insert(rem[0].0.to_string(), [rx, ry, rw, rh]);
            break;
        }
        let short = f64::min(rw, rh);
        let mut idx = 1;
        while idx < rem.len() && worst(&rem[..=idx], short) <= worst(&rem[..idx], short) {
            idx += 1;
        }
        let row = &rem[..idx];
        let s = row.iter().fold(0.0, |acc, (_, a)| acc + a);
        if rw >= rh {
            let band_w = s / rh;
            let mut cy = ry;
            for &(k, a) in row {
                let bh = a / band_w;
                out.insert(k.to_string(), [rx, cy, band_w, bh]);
                cy += bh;
            }
            rx += band_w;
            rw -= band_w;
        } else {
            let band_h = s / rw;
            let mut cx = rx;
            for &(k, a) in row {
                let bw = a / band_h;
                out.insert(k.to_string(), [cx, ry, bw, band_h]);
                cx += bw;
            }
            ry += band_h;
            rh -= band_h;
        }
        rem = &rem[idx..];
    }
    out
}

fn tile(boxes: &IndexMap<String, [f64; 4]>, key: &str) -> Result<[f64; 4], String> {
    // Only facts whose units sum to nothing leave a box out.
    boxes.get(key).copied().ok_or_else(|| {
        "undefined is not iterable (cannot read property Symbol(Symbol.iterator))".to_string()
    })
}

fn by_weight(items: &mut [(&str, u64)]) {
    items.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| cmp_str(a.0, b.0)));
}

fn weighted<'a>(items: &[(&'a str, u64)]) -> Vec<(&'a str, f64)> {
    items.iter().map(|&(k, v)| (k, v as f64)).collect()
}

fn render_area<'a>(
    c: &mut Canvas,
    tile_boxes: &mut IndexMap<&'a str, [f64; 4]>,
    area_boxes: &IndexMap<String, [f64; 4]>,
    by_area: &IndexMap<&str, Vec<&'a QuietFolderFact>>,
    area: &str,
    area_wt: u64,
) -> Result<(), String> {
    let [ax, ay, aw, ah] = tile(area_boxes, area)?;
    let opts = RectOpts {
        fill: Some(Paint::Color(LIGHT.surface)),
        stroke: Some(LIGHT.ink),
        sw: Some(2.2),
        mark: Some(Mark {
            kind: "subsystem".to_string(),
            area: Some(area.to_string()),
            total_units: Some(area_wt),
            ..Default::default()
        }),
        xd: Some(2),
        ..Default::default()
    };
    c.rect(ax, ay, aw, ah, opts);
    let pad = 4.0;
    let area_rows = &by_area[area];
    let mut sub_items: Vec<(&str, u64)> = area_rows
        .iter()
        .map(|r| (r.label.as_str(), r.total_units))
        .collect();
    by_weight(&mut sub_items);
    let inner = squarify(
        &weighted(&sub_items),
        ax + pad,
        ay + pad,
        f64::max(12.0, aw - 2.0 * pad),
        f64::max(12.0, ah - 2.0 * pad),
    );
    for r in area_rows {
        let fl = r.label.as_str();
        let [bx, by, bw, bh] = tile(&inner, fl)?;
        let ix = bx + 1.5;
        let iy = by + 1.5;
        let iw = f64::max(6.0, bw - 3.0);
        let ih = f64::max(6.0, bh - 3.0);
        tile_boxes.insert(fl, [ix, iy, iw, ih]);
        let opts = RectOpts {
            fill: Some(Paint::Color(COLORS.neutral)),
            stroke: Some(LIGHT.canvas),
            sw: Some(1.2),
            mark: Some(Mark {
                kind: "tile".to_string(),
                folder: Some(fl.to_string()),
                area: Some(area.to_string()),
                total_units: Some(r.total_units),
                ..Default::default()
            }),
            xd: Some(2),
            ..Default::default()
        };
        c.rect(ix, iy, iw, ih, opts);
        let tot = r.total_units as f64;
        let mut cur_x = ix;
        if r.quiet_units != 0 {
            let qw = iw * (r.quiet_units as f64 / tot);
            let opts = RectOpts {
                fill: Some(Paint::Color(COLORS.cat_a)),
                submark: folder_mark("quietShare", fl),
                xd: Some(2),
                ..Default::default()
            };
            c.rect(cur_x, iy, qw, ih, opts);
            cur_x += qw;
        }
        if r.both_units != 0 {
            let bw_both = iw * (r.both_units as f64 / tot);
            let opts = RectOpts {
                fill: Some(Paint::Color(COLORS.cat_c)),
                submark: folder_mark("bothShare", fl),
                xd: Some(2),
                ..Default::default()
            };
            c.rect(cur_x, iy, bw_both, ih, opts);
        }
    }
    Ok(())
}

// @topic svg-diagram-drawing
pub fn render_quiet_changes_treemap(facts: &QuietChangesFacts) -> Result<RenderedPicture, String> {
    let size = 13.0;
    let mut c = Canvas::new(size);
    let rows = &facts.folders;
    let mut by_area: IndexMap<&str, Vec<&QuietFolderFact>> = IndexMap::new();
    for r in rows {
        by_area.entry(r.area.as_str()).or_default().push(r);
    }

    let mut area_weights: Vec<(&str, u64)> = by_area
        .iter()
        .map(|(&area, list)| (area, list.iter().map(|r| r.total_units).sum()))
        .collect();
    by_weight(&mut area_weights);

    let tx0 = M;
    let ty0 = M;
    let tw = 1160.0;
    let th = 700.0;
    let area_boxes = squarify(&weighted(&area_weights), tx0, ty0, tw, th);
    let mut tile_boxes: IndexMap<&str, [f64; 4]> = IndexMap::new();

    for &(area, area_wt) in &area_weights {
        render_area(
            &mut c,
            &mut tile_boxes,
            &area_boxes,
            &by_area,
            area,
            area_wt,
        )?;
    }

    let mut candidates: Vec<&QuietFolderFact> = rows.iter().collect();
    candidates.sort_by(|a, b| {
        b.total_units
            .cmp(&a.total_units)
            .then_with(|| b.quiet_units.cmp(&a.quiet_units))
            .then_with(|| cmp_str(&to_lower_case(&a.label), &to_lower_case(&b.label)))
    });
    let mut labelled: Vec<String> = Vec::new();
    for r in candidates {
        if labelled.len() >= 15 {
            break;
        }
        let fl = r.label.as_str();
        let Some(&[ix, iy, iw, ih]) = tile_boxes.get(fl) else {
            continue;
        };
        let lw = measure_text(fl, size);
        let mut opts = TextOpts {
            halo: true,
            ..Default::default()
        };
        if iw >= lw + 10.0 && ih >= size + 8.0 {
            c.text(fl, ix + 5.0, iy + 5.0 + 0.82 * size, "tile-label", opts);
            labelled.push(fl.to_string());
        } else if ih >= lw + 10.0 && iw >= size + 8.0 {
            opts.rotate = true;
            c.text(
                fl,
                ix + 5.0 + 0.78 * size,
                iy + 5.0 + lw,
                "tile-label",
                opts,
            );
            labelled.push(fl.to_string());
        }
    }

    c.side.labelled_tiles = Some(labelled);
    let y = ty0 + th + 10.0 + size;
    use LegendPart::{Swatch, Text};
    let end = c.legend(
        y,
        &[
            Swatch(COLORS.cat_a),
            Text("quiet decision shift"),
            Swatch(COLORS.cat_c),
            Text("decision and contract"),
            Swatch(COLORS.neutral),
            Text("contract only; linear tile area by changed units, subsystem frames"),
        ],
    );
    Ok(c.finish(f64::max(tx0 + tw + M, end + M), y + 6.0))
}
