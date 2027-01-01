use crate::facts::cmp_ci;
use crate::model::{CardBundle, PictureRenderResult, PictureSidecar, SidecarMark};
use crate::verify::{
    MAX_CALLOUTS, PngSize, card_lines, expect, failed, group, group_num, legend_text, pattern,
    recover_bar_values, role_labels, sorted_labels, text_lines, undefined_read, verify_bars,
    verify_card_set, verify_picture_sidecar,
};
use archlens_core::js::to_fixed;
use indexmap::IndexMap;
use regex::Regex;
use std::collections::HashMap;
use std::sync::LazyLock;

use super::types::{QuietChangesFacts, QuietFolderFact};

/// The values a quiet-changes card header carries for one folder.
struct QuietCard {
    total_units: f64,
    quiet_units: f64,
    both_units: f64,
    contract_only_units: f64,
    gate_throw_default_deltas: f64,
    write_deltas: f64,
}

impl QuietCard {
    fn track(&self, key: &str) -> Option<f64> {
        match key {
            "decisionUnits" => Some(self.quiet_units + self.both_units),
            "gateThrowDefaultDeltas" => Some(self.gate_throw_default_deltas),
            "writeDeltas" => Some(self.write_deltas),
            "contractUnits" => Some(self.both_units + self.contract_only_units),
            _ => None,
        }
    }
}

fn quiet_track(row: &QuietFolderFact, key: &str) -> Option<f64> {
    let value = match key {
        "decisionUnits" => row.decision_units,
        "gateThrowDefaultDeltas" => row.gate_throw_default_deltas,
        "writeDeltas" => row.write_deltas,
        "contractUnits" => row.contract_units,
        _ => return None,
    };
    Some(value as f64)
}

// @topic picture-verification
pub fn verify_quiet_changes(
    facts: &QuietChangesFacts,
    text: &str,
    cards: &CardBundle,
    render: Option<&PictureRenderResult>,
    png_size: Option<PngSize>,
) -> Result<(), String> {
    static HEADER: LazyLock<Regex> = LazyLock::new(|| {
        pattern(
            r"^folder=({w}) base_files=({d}) head_files=({d}) changed_files=({d}) changed_lines=({d}) modified_decls=({d}) total_units=({d}) quiet_units=({d}) both_units=({d}) contract_only_units=({d}) gate_throw_deltas=({d}) write_deltas=({d}) guarded_op_deltas=({d}) removed_exports=({d}) unchanged_callers=({d}) untested_decision_units=({d})$",
        )
    });

    let mut want_folders: Vec<_> = facts.all_folders.iter().collect();
    want_folders.sort_by(|a, b| cmp_ci(&a.label, &b.label));
    let lines = text_lines(text);
    expect!(
        lines.len() == 2 + want_folders.len() + facts.units.len(),
        "RV2 text line count != facts"
    );
    expect!(
        lines[0].starts_with("# ") && lines[1].starts_with("# "),
        "RV2 text header"
    );

    let labels: Vec<&str> = want_folders.iter().map(|r| r.label.as_str()).collect();
    verify_card_set(cards, &labels, "RV2")?;

    let mut card_values: HashMap<&str, QuietCard> = HashMap::new();
    let mut card_units = 0;
    for r in &want_folders {
        let label = r.label.as_str();
        let card = card_lines(cards, label);
        let header = HEADER.captures(card[0]).filter(|c| group(c, 1) == label);
        let Some(header) = header else {
            return Err(failed(format!("RV2 card header {label}: {}", card[0])));
        };
        let value = |i: usize| group_num(&header, i + 2);
        expect!(
            card.len() - 1 == r.total_units as usize
                && value(5) == r.total_units as f64
                && value(6) == r.quiet_units as f64
                && value(7) == r.both_units as f64
                && value(8) == r.contract_only_units as f64
                && value(9) == r.gate_throw_default_deltas as f64
                && value(10) == r.write_deltas as f64
                && value(11) == r.guarded_op_deltas as f64
                && value(12) == r.removed_exports as f64,
            "RV2 card folder != facts {label}"
        );
        card_values.insert(
            label,
            QuietCard {
                total_units: value(5),
                quiet_units: value(6),
                both_units: value(7),
                contract_only_units: value(8),
                gate_throw_default_deltas: value(9),
                write_deltas: value(10),
            },
        );
        card_units += card.len() - 1;
    }
    expect!(
        card_units == facts.units.len(),
        "RV2 card unit total != facts"
    );

    let Some(render) = render else {
        return Ok(());
    };
    let folder_labels: Vec<String> = facts.all_folders.iter().map(|r| r.label.clone()).collect();
    verify_picture_sidecar(&render.svg, &render.sidecar, png_size, Some(&folder_labels))?;
    let sc = &render.sidecar;
    if sc.tracks.is_empty() && sc.marks.iter().any(|m| m.kind == "tile") {
        return verify_treemap(&facts.folders, &card_values, sc);
    }

    expect!(
        role_labels(sc, "row-label", false)
            .into_iter()
            .eq(facts.folders.iter().map(|r| r.label.as_str())),
        "RV2-T1 row labels != active folders"
    );
    expect!(
        role_labels(sc, "track-header", true)
            .into_iter()
            .eq(facts.tracks.iter().map(|t| t.label.as_str())),
        "RV2-T1 track headers != tracks"
    );
    let bars = recover_bar_values(sc)?;
    for r in &facts.folders {
        let card = card_values.get(r.label.as_str());
        if let (None, Some(first)) = (card, facts.tracks.first()) {
            return Err(undefined_read(&first.key));
        }
        verify_bars(
            &bars,
            &r.label,
            facts.tracks.iter().map(|t| {
                let key = t.key.as_str();
                (key, quiet_track(r, key), card.and_then(|c| c.track(key)))
            }),
            "RV2-T1",
        )?;
    }
    Ok(())
}

/// Marks or submarks of one kind, keyed as a JavaScript `Map` built from them would be.
fn marks_by<'a>(
    marks: &'a [SidecarMark],
    kind: &str,
    key: impl Fn(&'a SidecarMark) -> Option<&'a str>,
) -> IndexMap<Option<&'a str>, &'a SidecarMark> {
    marks
        .iter()
        .filter(|m| m.kind == kind)
        .map(|m| (key(m), m))
        .collect()
}

fn same_key_set<'a>(
    got: impl Iterator<Item = &'a Option<&'a str>>,
    want: impl IntoIterator<Item = &'a str>,
) -> bool {
    let got: Option<Vec<&str>> = got.copied().collect();
    got.is_some_and(|got| sorted_labels(got) == sorted_labels(want))
}

fn verify_treemap(
    rows: &[QuietFolderFact],
    card_values: &HashMap<&str, QuietCard>,
    sc: &PictureSidecar,
) -> Result<(), String> {
    let tile_labels: Vec<_> = sc.texts.iter().filter(|t| t.role == "tile-label").collect();
    expect!(
        tile_labels.len() <= MAX_CALLOUTS
            && tile_labels
                .iter()
                .map(|t| &t.text)
                .eq(sc.labelled_tiles.iter().flatten()),
        "RV2-T3 tile labels mismatch"
    );
    expect!(
        !legend_text(sc).contains("sqrt"),
        "RV2-T3 legend must not say sqrt"
    );

    let by_label: IndexMap<&str, &QuietFolderFact> =
        rows.iter().map(|r| (r.label.as_str(), r)).collect();
    let total_units = rows.iter().fold(0.0, |s, r| s + r.total_units as f64);
    let subs = marks_by(&sc.marks, "subsystem", |m| m.area.as_deref());
    let mut want_subs: IndexMap<&str, f64> = IndexMap::new();
    for r in rows {
        *want_subs.entry(r.area.as_str()).or_insert(0.0) += r.total_units as f64;
    }
    expect!(
        same_key_set(subs.keys(), want_subs.keys().copied()),
        "RV2-T3 subsystem set != active areas"
    );
    let total_sub_area = subs.values().fold(0.0, |s, m| s + m.r#box[2] * m.r#box[3]);
    for (area, m) in &subs {
        let area = area.unwrap_or_default();
        let want = want_subs.get(area).copied().unwrap_or(f64::NAN);
        expect!(
            m.total_units.map(|n| n as f64) == Some(want),
            "RV2-T3 subsystem units {area}"
        );
        let fraction = m.r#box[2] * m.r#box[3] / total_sub_area;
        expect!(
            (fraction - want / total_units).abs() < 1e-4,
            "RV2-T3 subsystem linear area {area}: {}",
            to_fixed(fraction, 5)
        );
    }

    let tiles = marks_by(&sc.marks, "tile", |m| m.folder.as_deref());
    expect!(
        same_key_set(tiles.keys(), by_label.keys().copied()),
        "RV2-T3 tile set != active folders"
    );
    let total_area = tiles.values().fold(0.0, |s, m| s + m.r#box[2] * m.r#box[3]);
    let quiet = marks_by(&sc.submarks, "quietShare", |m| m.folder.as_deref());
    let both = marks_by(&sc.submarks, "bothShare", |m| m.folder.as_deref());

    for (folder, m) in &tiles {
        let label = folder.unwrap_or_default();
        let r = by_label
            .get(label)
            .ok_or_else(|| undefined_read("totalUnits"))?;
        let card = card_values.get(label);
        let [_, _, width, height] = m.r#box;
        // JavaScript reads the card only once the tile agrees with the facts.
        let agrees = m.total_units == Some(r.total_units);
        if agrees && card.is_none() {
            return Err(undefined_read("totalUnits"));
        }
        let card = card.filter(|c| {
            agrees
                && c.total_units == r.total_units as f64
                && m.area.as_deref() == Some(r.area.as_str())
        });
        let Some(card) = card else {
            return Err(failed(format!("RV2-T3 tile meta/card parity {label}")));
        };
        let fraction = width * height / total_area;
        let weight = r.total_units as f64 / total_units;
        expect!(
            (fraction - weight).abs() < 0.015,
            "RV2-T3 tile linear area ratio {label}: {} vs {}",
            to_fixed(fraction, 4),
            to_fixed(weight, 4)
        );
        let quiet_width = quiet.get(folder).map_or(0.0, |m| m.r#box[2]);
        let both_width = both.get(folder).map_or(0.0, |m| m.r#box[2]);
        expect!(
            (quiet_width - width * (card.quiet_units / card.total_units)).abs() <= 0.02,
            "RV2-T3 quietShare {label}"
        );
        expect!(
            (both_width - width * (card.both_units / card.total_units)).abs() <= 0.02,
            "RV2-T3 bothShare {label}"
        );
    }

    for t in tile_labels {
        let tile = tiles
            .get(&Some(t.text.as_str()))
            .ok_or_else(|| undefined_read("box"))?;
        let [bx, by, bw, bh] = tile.r#box;
        let tb = t.r#box;
        expect!(
            bx <= tb[0] && tb[2] <= bx + bw && by <= tb[1] && tb[3] <= by + bh,
            "RV2-T3 label outside tile: {}",
            t.text
        );
    }
    Ok(())
}
