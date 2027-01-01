use crate::facts::cmp_ci;
use crate::model::{CardBundle, PictureRenderResult};
use crate::verify::{
    PngSize, card_lines, dash_or, expect, failed, group, group_num, legend_text, pattern,
    recover_bar_values, role_labels, text_lines, verify_bars, verify_card_set,
    verify_picture_sidecar,
};
use archlens_core::js::to_number;
use regex::Regex;
use std::collections::HashMap;
use std::sync::LazyLock;

use super::types::{CoverageFacts, CoverageFolderFact, CoverageRevisionStatus, FileCoverageStatus};

// @topic picture-verification
pub fn verify_coverage(
    facts: &CoverageFacts,
    text: &str,
    cards: &CardBundle,
    render: Option<&PictureRenderResult>,
    png_size: Option<PngSize>,
) -> Result<(), String> {
    let unchecked = facts.coverage_revision_status == CoverageRevisionStatus::Unchecked;

    let lines = text_lines(text);
    expect!(
        lines.len() == 2 + facts.files.len(),
        "V2 text line count != facts"
    );
    expect!(
        lines[0].starts_with("# ") && lines[1].starts_with("# "),
        "V2 text header"
    );
    if facts.coverage_missing {
        expect!(
            lines[0].contains("coverage missing"),
            "V2 text header must state coverage missing"
        );
    } else if unchecked {
        expect!(
            lines[0].contains("could not be checked"),
            "V2 text header must disclose unchecked coverage revision"
        );
    }

    for (want, line) in facts.files.iter().zip(&lines[2..]) {
        let cols: Vec<&str> = line.split('\t').collect();
        expect!(cols.len() == 8, "V2 text file row column count: {line}");
        let status = match want.status {
            FileCoverageStatus::Loaded => "loaded",
            FileCoverageStatus::NotLoaded => "not-loaded",
            FileCoverageStatus::Missing => "coverage-missing",
        };
        expect!(
            cols[0] == want.path
                && cols[1] == want.folder
                && to_number(cols[2]) == want.lines as f64
                && cols[3] == dash_or(want.hits)
                && cols[4] == dash_or(want.branch_arms.map(|n| n as f64))
                && cols[5] == dash_or(want.unhit_branch_arms.map(|n| n as f64))
                && to_number(cols[6]) == want.churn as f64
                && cols[7] == status,
            "V2 text file row mismatch at {}",
            want.path
        );
    }

    let mut rows: Vec<_> = facts.rows.iter().collect();
    rows.sort_by(|a, b| cmp_ci(&a.label, &b.label));
    let labels: Vec<&str> = rows.iter().map(|r| r.label.as_str()).collect();
    verify_card_set(cards, &labels, "V2")?;
    let card_values = verify_card_rows(facts, &rows, cards)?;

    let Some(render) = render else {
        return Ok(());
    };
    let folder_labels: Vec<String> = facts.rows.iter().map(|r| r.label.clone()).collect();
    verify_picture_sidecar(&render.svg, &render.sidecar, png_size, Some(&folder_labels))?;
    let sc = &render.sidecar;
    expect!(
        role_labels(sc, "row-label", false)
            .into_iter()
            .eq(facts.rows.iter().map(|r| r.label.as_str())),
        "V2 row labels != sorted rows"
    );
    expect!(
        role_labels(sc, "track-header", true)
            .into_iter()
            .eq(facts.tracks.iter().map(|t| t.label.as_str())),
        "V2 track headers != tracks"
    );
    if facts.coverage_missing {
        expect!(
            legend_text(sc).contains("coverage missing"),
            "V2 legend must state coverage missing"
        );
    } else if unchecked {
        expect!(
            legend_text(sc).contains("coverage revision unchecked"),
            "V2 legend must disclose unchecked revision"
        );
    }

    let bars = recover_bar_values(sc)?;
    for r in &facts.rows {
        let card = card_values.get(r.label.as_str());
        verify_bars(
            &bars,
            &r.label,
            facts.tracks.iter().map(|t| {
                let (fact, at) = match t.key.as_str() {
                    "lines" => (Some(r.lines), Some(0)),
                    "untestedLines" => (Some(r.untested_lines), Some(1)),
                    "coldBranches" => (Some(r.cold_branches), Some(2)),
                    "churn" => (Some(r.churn), Some(3)),
                    _ => (None, None),
                };
                let card = card.zip(at).map(|(values, at)| values[at]);
                (t.key.as_str(), fact.map(|n| n as f64), card)
            }),
            "V2",
        )?;
    }
    Ok(())
}

fn verify_card_rows<'a>(
    facts: &CoverageFacts,
    rows: &[&'a CoverageFolderFact],
    cards: &CardBundle,
) -> Result<HashMap<&'a str, [f64; 4]>, String> {
    static HEADER: LazyLock<Regex> = LazyLock::new(|| {
        pattern(
            r"^folder=({w}) files=({d}) not_loaded_files=({d}) lines=({d}) untested_lines=({d}) not_loaded_lines=({d}) cold_branches=({d}) churn=({d}) coverage=({w})$",
        )
    });
    static FILE: LazyLock<Regex> = LazyLock::new(|| {
        pattern(
            r"^file\t({w})\tlines=({d})\thits=(-|{d})\tbranch_arms=(-|{d})\tunhit_branch_arms=(-|{d})\tchurn=({d})\tstatus=(loaded|not-loaded|coverage-missing)$",
        )
    });

    // Lines, untested lines, cold branches and churn, as each card header gives them.
    let mut card_values: HashMap<&str, [f64; 4]> = HashMap::new();
    let mut card_files = 0;
    for r in rows {
        let label = r.label.as_str();
        let card = card_lines(cards, label);
        let header = HEADER.captures(card[0]).filter(|c| group(c, 1) == label);
        let Some(header) = header else {
            return Err(failed(format!("V2 card header {label}: {}", card[0])));
        };
        let value = |i: usize| group_num(&header, i + 2);
        expect!(
            value(0) == (card.len() - 1) as f64
                && value(0) == r.files as f64
                && value(1) == r.not_loaded_files as f64
                && value(2) == r.lines as f64
                && value(3) == r.untested_lines as f64
                && value(4) == r.not_loaded_lines as f64
                && value(5) == r.cold_branches as f64
                && value(6) == r.churn as f64,
            "V2 card folder != facts {label}"
        );
        let mut sum_lines = 0.0;
        let mut sum_untested = 0.0;
        let mut sum_not_loaded_files = 0.0;
        let mut sum_not_loaded_lines = 0.0;
        let mut sum_cold = 0.0;
        let mut sum_churn = 0.0;
        for line in &card[1..] {
            let Some(file) = FILE.captures(line) else {
                return Err(failed(format!("V2 card file row {label}: {line}")));
            };
            let optional = |i: usize| (group(&file, i) != "-").then(|| group_num(&file, i));
            let file_lines = group_num(&file, 2);
            let hits = optional(3);
            sum_lines += file_lines;
            sum_churn += group_num(&file, 6);
            if !facts.coverage_missing {
                if group(&file, 7) == "not-loaded" {
                    sum_not_loaded_files += 1.0;
                    sum_not_loaded_lines += file_lines;
                }
                if hits == Some(0.0) {
                    sum_untested += file_lines;
                }
                if hits.unwrap_or(0.0) > 0.0 {
                    sum_cold += optional(5).unwrap_or(0.0);
                }
            }
        }
        expect!(
            sum_lines == r.lines as f64
                && sum_untested == r.untested_lines as f64
                && sum_not_loaded_files == r.not_loaded_files as f64
                && sum_not_loaded_lines == r.not_loaded_lines as f64
                && sum_cold == r.cold_branches as f64
                && sum_churn == r.churn as f64,
            "V2 card file sums != header {label}"
        );
        card_values.insert(label, [value(2), value(3), value(5), value(6)]);
        card_files += card.len() - 1;
    }
    expect!(
        card_files == facts.files.len(),
        "V2 card total files != facts"
    );
    Ok(card_values)
}
