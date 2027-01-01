use super::ReportFacts;
use super::side::side_facts;
use crate::hunks::{hunks_between, source_lines};
use archlens_core::{Artifact, ReviewViewsData};
use archlens_report_model::records::{ChangeStatus, ChangedFile, CodeRow, FlowSide, Hunk, RowKind};
use archlens_types::languages::excluded_reason;
use std::cmp::Ordering;
use std::collections::BTreeSet;

const DIFF_CONTEXT: u32 = 3;

/// The changed line numbers a file's hunks give on one side.
pub(super) fn side_lines(changed: &ChangedFile, side: FlowSide) -> impl Iterator<Item = u32> {
    changed.hunks.iter().flat_map(move |h| match side {
        FlowSide::Head => h.added.iter().copied(),
        FlowSide::Base => h.deleted.iter().copied(),
    })
}

/// The diff of a file as groups of rows with a few unchanged lines around each change.
fn sections(hunks: &[Hunk], after: u32) -> Vec<Vec<CodeRow>> {
    let row = |kind, side, line| CodeRow {
        kind,
        side,
        line,
        focus: None,
    };
    let context = |rows: &mut Vec<CodeRow>, from: u32, to: u32| {
        rows.extend((from..=to).map(|n| row(RowKind::Ctx, FlowSide::Head, n)));
    };
    let mut out = Vec::new();
    let mut current = Vec::new();
    let mut next = 1;
    for h in hunks {
        let first = if h.new[1] == 0 {
            h.new[0] + 1
        } else {
            h.new[0]
        };
        let start = first.saturating_sub(DIFF_CONTEXT).max(1);
        if !current.is_empty() && start > next + DIFF_CONTEXT {
            context(&mut current, next, after.min(next + DIFF_CONTEXT - 1));
            out.push(std::mem::take(&mut current));
        }
        let from = if current.is_empty() { start } else { next };
        context(&mut current, from, first - 1);
        current.extend(
            h.deleted
                .iter()
                .map(|&n| row(RowKind::Del, FlowSide::Base, n)),
        );
        current.extend(
            h.added
                .iter()
                .map(|&n| row(RowKind::Add, FlowSide::Head, n)),
        );
        next = first + h.new[1];
    }
    if !current.is_empty() {
        context(&mut current, next, after.min(next + DIFF_CONTEXT - 1));
        out.push(current);
    }
    out
}

fn net_lines(before: &str, after: &str) -> String {
    let (before, after) = (
        source_lines(Some(before)).len(),
        source_lines(Some(after)).len(),
    );
    match after.cmp(&before) {
        Ordering::Greater => format!("+{}", after - before),
        Ordering::Less => format!("−{}", before - after),
        Ordering::Equal => "±0".to_owned(),
    }
}

fn changed_file(data: &ReviewViewsData, a: &Artifact) -> Option<ChangedFile> {
    let status = ChangeStatus::from_name(&a.status)?;
    let sources = &data.review.sources;
    let base_path = a.previous_path.as_ref().unwrap_or(&a.path);
    let before = match status {
        ChangeStatus::Added => Some(""),
        _ => sources.base.get(base_path).map(String::as_str),
    };
    let after = match status {
        ChangeStatus::Removed => Some(""),
        _ => sources.head.get(&a.path).map(String::as_str),
    };
    let availability = |wanted: &str| {
        [&a.before, &a.after]
            .into_iter()
            .flatten()
            .any(|entry| entry.availability == wanted)
    };
    let binary = a.category == "binary" || availability("binary");
    let excluded = availability("excluded");
    let captured = before.zip(after);
    let diff = captured.map(|(before, after)| hunks_between(Some(before), Some(after)));
    // A coarse diff marks every line of both files; it is no evidence of which lines changed.
    let coarse = diff.as_ref().is_some_and(|d| d.coarse);
    let hunks = match diff {
        Some(diff) if !diff.coarse => diff.hunks,
        _ => Vec::new(),
    };
    let stat = match captured {
        _ if excluded => format!("changed, {}", excluded_reason(&a.path)),
        Some((before, after)) if coarse => format!(
            "changed, lines not computable (net {} lines)",
            net_lines(before, after)
        ),
        None => "changed, lines not computable".to_owned(),
        Some(_) => format!(
            "+{} −{}",
            hunks.iter().map(|h| h.added.len()).sum::<usize>(),
            hunks.iter().map(|h| h.deleted.len()).sum::<usize>()
        ),
    };
    let head_lines = source_lines(sources.head.get(&a.path).map(String::as_str)).len();
    Some(ChangedFile {
        file: a.path.clone(),
        previous_path: a.previous_path.clone().filter(|p| !p.is_empty()),
        status,
        sections: sections(&hunks, head_lines as u32),
        hunks,
        stat,
        uncaptured: captured.is_none().then_some(true),
        binary: binary.then_some(true),
        excluded: excluded.then_some(true),
        coarse: coarse.then_some(true),
    })
}

// @topic report-claim-checking
pub fn report_facts(data: &ReviewViewsData) -> ReportFacts<'_> {
    let changed: Vec<ChangedFile> = data
        .artifacts
        .iter()
        .filter_map(|artifact| changed_file(data, artifact))
        .collect();
    let by_head = changed
        .iter()
        .enumerate()
        .filter(|(_, c)| c.status != ChangeStatus::Removed)
        .map(|(i, c)| (c.file.clone(), i))
        .collect();
    let by_base = changed
        .iter()
        .enumerate()
        .filter(|(_, c)| c.status != ChangeStatus::Added)
        .map(|(i, c)| (c.previous_path.as_ref().unwrap_or(&c.file).clone(), i))
        .collect();
    ReportFacts {
        data,
        changed,
        by_head,
        by_base,
        base: side_facts(data, FlowSide::Base),
        head: side_facts(data, FlowSide::Head),
    }
}

// @topic line-diffing
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChangedLines {
    Lines(BTreeSet<u32>),
    All,
    Unknown,
}

// @topic line-diffing
pub fn changed_lines(facts: &ReportFacts<'_>, side: FlowSide, file: &str) -> ChangedLines {
    let index = match side {
        FlowSide::Head => facts.by_head.get(file),
        FlowSide::Base => facts.by_base.get(file),
    };
    let Some(changed) = index.map(|&i| &facts.changed[i]) else {
        return ChangedLines::Lines(BTreeSet::new());
    };
    match (side, changed.status) {
        (FlowSide::Head, ChangeStatus::Added) | (FlowSide::Base, ChangeStatus::Removed) => {
            ChangedLines::All
        }
        _ if archlens_report_model::changes::line_limit(Some(changed)).is_some() => {
            ChangedLines::Unknown
        }
        _ => ChangedLines::Lines(side_lines(changed, side).collect()),
    }
}

// @topic line-diffing
pub fn deletion_points(facts: &ReportFacts<'_>, file: &str) -> BTreeSet<u32> {
    facts
        .by_head
        .get(file)
        .into_iter()
        .flat_map(|&i| &facts.changed[i].hunks)
        .filter(|h| h.new[1] == 0)
        .flat_map(|h| [h.new[0], h.new[0] + 1])
        .collect()
}
