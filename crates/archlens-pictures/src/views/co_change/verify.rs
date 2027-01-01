use super::render::GREY_STEPS;
use crate::facts::cmp_ci;
use crate::model::{CardBundle, PictureRenderResult, PictureSidecar};
use crate::verify::{
    PngSize, SPACE, card_lines, expect, failed, group, group_num, num, pattern, role_labels,
    text_lines, undefined_read, verify_card_set, verify_picture_sidecar,
};
use archlens_core::js::{math_round, to_number};
use indexmap::IndexMap;
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use super::types::{CoChangeFacts, CoChangeFolderFact};

#[derive(Clone, PartialEq)]
struct CardPair {
    cochange: f64,
    runtime_link: bool,
    coral: bool,
}

/// `Array.prototype.slice` bounds for an index that may be negative or NaN.
fn slice_index(at: f64, len: usize) -> usize {
    let at = if at.is_nan() { 0.0 } else { at };
    let at = if at < 0.0 { at + len as f64 } else { at };
    at.clamp(0.0, len as f64) as usize
}

// @topic picture-verification
pub fn verify_co_change(
    facts: &CoChangeFacts,
    text: &str,
    cards: &CardBundle,
    render: Option<&PictureRenderResult>,
    png_size: Option<PngSize>,
) -> Result<(), String> {
    let mut cluster_of: IndexMap<&str, String> = IndexMap::new();
    for (i, cluster) in facts.clusters.iter().enumerate() {
        for folder in &cluster.folders {
            cluster_of.insert(folder, format!("K{:02}", i + 1));
        }
    }
    let cluster_id = |folder: &str| cluster_of.get(folder).map_or("-", String::as_str);

    let mut want_folders: Vec<_> = facts.folders.iter().collect();
    want_folders.sort_by(|a, b| cmp_ci(&a.label, &b.label));
    let mut want_pairs: Vec<_> = facts.pairs.iter().collect();
    want_pairs.sort_by(|a, b| cmp_ci(&a.a, &b.a).then_with(|| cmp_ci(&a.b, &b.b)));
    let lines = text_lines(text);
    expect!(
        lines.len() == 2 + want_folders.len() + want_pairs.len(),
        "V1 text line count != facts"
    );
    expect!(
        lines[0].starts_with("# ") && lines[1].starts_with("# "),
        "V1 text header"
    );

    let min_commits = facts.coral_min_commits as f64;
    let mut got_folders = Vec::new();
    let mut got_pairs = Vec::new();
    for line in &lines[2..] {
        let cols: Vec<&str> = line.split('\t').collect();
        if cols[0] == "folder" {
            expect!(
                cols.len() == 4 && cols[3] == cluster_id(cols[1]),
                "V1 text folder row: {line}"
            );
            got_folders.push((cols[1], to_number(cols[2])));
        } else {
            expect!(
                cols[0] == "pair" && cols.len() == 5,
                "V1 text pair row: {line}"
            );
            let cochange = to_number(cols[3]);
            let runtime_link = cols[4] == "1";
            let pair = CardPair {
                cochange,
                runtime_link,
                coral: cochange >= min_commits && !runtime_link,
            };
            got_pairs.push((cols[1], cols[2], pair));
        }
    }
    let want_pairs: Vec<(&str, &str, CardPair)> = want_pairs
        .iter()
        .map(|p| {
            let pair = CardPair {
                cochange: p.cochange as f64,
                runtime_link: p.runtime_link,
                coral: p.coral,
            };
            (p.a.as_str(), p.b.as_str(), pair)
        })
        .collect();
    expect!(
        got_folders.into_iter().eq(want_folders
            .iter()
            .map(|r| (r.label.as_str(), r.active_commits as f64)))
            && got_pairs == want_pairs,
        "V1 text != facts"
    );

    let card_active = verify_cards(
        facts,
        cards,
        &cluster_of,
        cluster_id,
        &want_folders,
        &want_pairs,
        min_commits,
    )?;

    let Some(render) = render else {
        return Ok(());
    };
    let want_labels: Vec<String> = facts.folders.iter().map(|r| r.label.clone()).collect();
    verify_picture_sidecar(&render.svg, &render.sidecar, png_size, Some(&want_labels))?;
    let sc = &render.sidecar;
    expect!(
        role_labels(sc, "row-label", false)
            .into_iter()
            .eq(&want_labels),
        "V1 row labels != facts"
    );
    expect!(
        role_labels(sc, "col-label", true)
            .into_iter()
            .eq(&want_labels),
        "V1 col labels != facts"
    );
    verify_matrix(facts, sc, &want_labels, &card_active)
}

fn verify_cards<'a, 'c>(
    facts: &'a CoChangeFacts,
    cards: &CardBundle,
    cluster_of: &'c IndexMap<&'a str, String>,
    cluster_id: impl Fn(&str) -> &'c str,
    want_folders: &[&'a CoChangeFolderFact],
    want_pairs: &[(&'a str, &'a str, CardPair)],
    min_commits: f64,
) -> Result<HashMap<&'a str, f64>, String> {
    static HEADER: LazyLock<Regex> = LazyLock::new(|| {
        pattern(&format!(
            r"^folder=({{w}}) active_commits=({{d}}) commits_window=({{d}}) coral_min_commits=({{d}}) partners=({{d}}) coral_partners=({{d}}) cluster=({{w}}) cluster_members=([^{SPACE}]*)$"
        ))
    });
    static PARTNER: LazyLock<Regex> = LazyLock::new(|| {
        pattern(r"^partner\t({w})\tcochange=({d})\truntime_link=([01])\tcoral=([01])$")
    });

    let labels: Vec<&str> = want_folders.iter().map(|r| r.label.as_str()).collect();
    verify_card_set(cards, &labels, "V1")?;

    let mut card_active: HashMap<&str, f64> = HashMap::new();
    let mut card_pairs: IndexMap<(&str, &str), CardPair> = IndexMap::new();
    for r in want_folders {
        let label = r.label.as_str();
        let card = card_lines(cards, label);
        let header = HEADER.captures(card[0]).filter(|c| {
            group(c, 1) == label
                && group_num(c, 2) == r.active_commits as f64
                && group_num(c, 3) == facts.commits_count as f64
                && group_num(c, 4) == min_commits
                && group_num(c, 5) == (card.len() - 1) as f64
        });
        let Some(header) = header else {
            return Err(failed(format!("V1 card header {label}: {}", card[0])));
        };
        let cluster = cluster_id(label);
        let mut members: Vec<&str> = cluster_of
            .iter()
            .filter(|(_, id)| cluster != "-" && id.as_str() == cluster)
            .map(|(folder, _)| *folder)
            .collect();
        members.sort_by(|a, b| cmp_ci(a, b));
        expect!(
            group(&header, 7) == cluster && group(&header, 8) == members.join(","),
            "V1 card cluster {label}"
        );
        card_active.insert(label, group_num(&header, 2));

        let mut coral_count = 0;
        let mut previous: Option<(f64, &str)> = None;
        for &line in &card[1..] {
            let Some(row) = PARTNER.captures(line) else {
                return Err(failed(format!("V1 card partner row {label}: {line}")));
            };
            let other = group(&row, 1);
            let cochange = group_num(&row, 2);
            let runtime_link = group(&row, 3) == "1";
            let coral = group(&row, 4) == "1";
            expect!(
                coral == (cochange >= min_commits && !runtime_link),
                "V1 coral flag {label}->{other}"
            );
            if let Some((count, partner)) = previous {
                expect!(
                    count > cochange || (count == cochange && cmp_ci(partner, other).is_le()),
                    "V1 card partner sort order {label}"
                );
            }
            previous = Some((cochange, other));
            if coral {
                coral_count += 1;
            }
            let (a, b) = if cmp_ci(label, other).is_le() {
                (label, other)
            } else {
                (other, label)
            };
            let pair = CardPair {
                cochange,
                runtime_link,
                coral,
            };
            match card_pairs.get(&(a, b)) {
                Some(existing) => expect!(*existing == pair, "V1 card pair mismatch {a} {b}"),
                None => {
                    card_pairs.insert((a, b), pair);
                }
            }
        }
        expect!(
            f64::from(coral_count) == group_num(&header, 6),
            "V1 card coral partner count {label}"
        );
    }
    let mut sorted_card_pairs: Vec<(&str, &str, CardPair)> = card_pairs
        .into_iter()
        .map(|((a, b), pair)| (a, b, pair))
        .collect();
    sorted_card_pairs.sort_by(|x, y| cmp_ci(x.0, y.0).then_with(|| cmp_ci(x.1, y.1)));
    expect!(
        sorted_card_pairs.as_slice() == want_pairs,
        "V1 card pairs != facts"
    );
    Ok(card_active)
}

fn verify_matrix(
    facts: &CoChangeFacts,
    sc: &PictureSidecar,
    want_labels: &[String],
    card_active: &HashMap<&str, f64>,
) -> Result<(), String> {
    let x0 = sc.x0.unwrap_or(f64::NAN);
    let y0 = sc.y0.unwrap_or(f64::NAN);
    let cell = sc.cell.unwrap_or(f64::NAN);
    let bw = sc.bw.unwrap_or(f64::NAN);
    let max_active = sc.max_active.unwrap_or(f64::NAN);
    // A mark outside the matrix reads as JavaScript's `undefined` label.
    let label_at = |i: f64| {
        if i >= 0.0 && i < want_labels.len() as f64 {
            want_labels[i as usize].as_str()
        } else {
            "undefined"
        }
    };
    let grey_bucket = |fill: &str| {
        [
            (GREY_STEPS.a, "a"),
            (GREY_STEPS.b, "b"),
            (GREY_STEPS.c, "c"),
            (GREY_STEPS.d, "d"),
        ]
        .into_iter()
        .find_map(|(grey, bucket)| (grey == fill).then_some(bucket))
    };

    let mut cells: HashMap<(&str, &str), Option<&str>> = HashMap::new();
    let mut corals: HashSet<(&str, &str)> = HashSet::new();
    let mut clusters: Vec<(f64, f64, &[String])> = Vec::new();
    let mut marginals: HashMap<&str, f64> = HashMap::new();
    for m in &sc.marks {
        let [bx, by, mw, mh] = m.r#box;
        let col = ((bx + mw / 2.0 - x0) / cell).floor();
        let row = ((by + mh / 2.0 - y0) / cell).floor();
        match m.kind.as_str() {
            "cell" => {
                let key = (label_at(row), label_at(col));
                expect!(
                    !cells.contains_key(&key) && row != col,
                    "V1 duplicate or diagonal cell: {}\0{}",
                    key.0,
                    key.1
                );
                cells.insert(key, grey_bucket(&m.fill));
            }
            "coral" => {
                corals.insert((label_at(row), label_at(col)));
            }
            "cluster" => {
                let start = math_round((bx - x0) / cell);
                let end = start + math_round(mw / cell) - 1.0;
                let from = slice_index(start, want_labels.len());
                let to = slice_index(end + 1.0, want_labels.len()).max(from);
                clusters.push((start, end, &want_labels[from..to]));
            }
            "marginal" => {
                marginals.insert(label_at(row), math_round(mw / bw * max_active));
            }
            _ => {}
        }
    }

    let mut want_cells: HashMap<(&str, &str), &str> = HashMap::new();
    let mut want_corals: HashSet<(&str, &str)> = HashSet::new();
    for p in &facts.pairs {
        let step = facts.steps.iter().rfind(|s| p.cochange >= s.min);
        let bucket = step
            .ok_or_else(|| undefined_read("bucket"))?
            .bucket
            .as_str();
        for key in [(p.a.as_str(), p.b.as_str()), (p.b.as_str(), p.a.as_str())] {
            want_cells.insert(key, bucket);
            if p.coral {
                want_corals.insert(key);
            }
        }
    }
    expect!(
        cells.len() == want_cells.len()
            && want_cells
                .iter()
                .all(|(key, bucket)| cells.get(key) == Some(&Some(*bucket)))
            && corals == want_corals
            && clusters.len() == facts.clusters.len()
            && clusters
                .iter()
                .zip(&facts.clusters)
                .all(|((start, end, folders), want)| *start == want.start as f64
                    && *end == want.end as f64
                    && *folders == want.folders),
        "V1 cells/corals/clusters != facts"
    );
    for r in &facts.folders {
        let card = card_active.get(r.label.as_str()).copied();
        let bar = marginals.get(r.label.as_str()).copied().unwrap_or(0.0);
        expect!(
            bar == r.active_commits as f64 && card == Some(bar),
            "V1 card-to-picture marginal parity mismatch on {}: bar={}, card={}",
            r.label,
            num(bar),
            card.map_or_else(|| "undefined".to_string(), num)
        );
    }
    Ok(())
}
