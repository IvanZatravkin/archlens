use crate::facts::{cmp_ci, cmp_str};
use crate::model::{CardBundle, PictureRenderResult};
use crate::verify::{
    PngSize, card_lines, expect, failed, group, group_num, pattern, recover_bar_values,
    role_labels, text_lines, undefined_read, verify_bars, verify_card_set, verify_picture_sidecar,
};
use archlens_core::js::to_lower_case;
use regex::Regex;
use std::collections::HashMap;
use std::sync::LazyLock;

use super::types::LinkChangesFacts;

// @topic picture-verification
pub fn verify_link_changes(
    facts: &LinkChangesFacts,
    text: &str,
    cards: &CardBundle,
    render: Option<&PictureRenderResult>,
    png_size: Option<PngSize>,
) -> Result<(), String> {
    static HEADER: LazyLock<Regex> = LazyLock::new(|| {
        pattern(
            r"^folder=({w}) tier=({d}) order=({d}) files=({d})->({d})\(~({d})\) pairs=({d})\(out=({d}),in=({d}),coral=({d})\) added=({d}) removed=({d}) modified=({d}) out=\+({d})/-({d})/~({d}) in=\+({d})/-({d})/~({d}) rt=\+({d})/-({d})\(coral=\+({d})\) ty=\+({d})/-({d})$",
        )
    });

    let mut want_folders: Vec<_> = facts.folders.iter().collect();
    want_folders.sort_by(|a, b| cmp_ci(&a.label, &b.label));
    let lines = text_lines(text);
    expect!(
        lines.len() == 2 + want_folders.len() + facts.pairs.len(),
        "RV1 text line count != facts"
    );
    expect!(
        lines[0].starts_with("# ") && lines[1].starts_with("# "),
        "RV1 text header"
    );

    let labels: Vec<&str> = want_folders.iter().map(|r| r.label.as_str()).collect();
    verify_card_set(cards, &labels, "RV1")?;

    let mut card_totals: HashMap<&str, [f64; 3]> = HashMap::new();
    let mut partner_rows = 0;
    for r in &want_folders {
        let label = r.label.as_str();
        let card = card_lines(cards, label);
        let header = HEADER.captures(card[0]).filter(|c| group(c, 1) == label);
        let Some(header) = header else {
            return Err(failed(format!("RV1 card header {label}: {}", card[0])));
        };
        let value = |i: usize| group_num(&header, i + 2);
        expect!(
            value(5) == (card.len() - 1) as f64
                && value(6) + value(7) == value(5)
                && value(9) == r.added as f64
                && value(10) == r.removed as f64
                && value(11) == r.modified as f64
                && value(18) == r.added_runtime as f64
                && value(19) == r.removed_runtime as f64
                && value(20) == r.added_coral_runtime as f64
                && value(21) == r.added_type as f64
                && value(22) == r.removed_type as f64,
            "RV1 card folder != facts {label}"
        );
        card_totals.insert(label, [value(9), value(10), value(11)]);
        partner_rows += card.len() - 1;
    }
    expect!(
        partner_rows == facts.pairs.len() * 2,
        "RV1 total card partner rows != 2 * pairs"
    );

    let Some(render) = render else {
        return Ok(());
    };
    let folder_labels: Vec<String> = facts.folders.iter().map(|r| r.label.clone()).collect();
    verify_picture_sidecar(&render.svg, &render.sidecar, png_size, Some(&folder_labels))?;
    let sc = &render.sidecar;
    let mut want_rows: Vec<_> = facts.folders.iter().collect();
    want_rows.sort_by(|a, b| {
        b.total_changed
            .cmp(&a.total_changed)
            .then_with(|| b.added.cmp(&a.added))
            .then_with(|| cmp_str(&to_lower_case(&a.label), &to_lower_case(&b.label)))
    });
    expect!(
        role_labels(sc, "row-label", false)
            .into_iter()
            .eq(want_rows.iter().map(|r| r.label.as_str())),
        "RV1-T3 row labels != sorted folders"
    );
    let bars = recover_bar_values(sc)?;
    for r in want_rows {
        let [added, removed, modified] = card_totals
            .get(r.label.as_str())
            .copied()
            .ok_or_else(|| undefined_read("removed"))?;
        verify_bars(
            &bars,
            &r.label,
            [
                ("removed", Some(r.removed as f64), Some(removed)),
                ("added", Some(r.added as f64), Some(added)),
                ("modified", Some(r.modified as f64), Some(modified)),
            ],
            "RV1-T3",
        )?;
    }
    Ok(())
}
