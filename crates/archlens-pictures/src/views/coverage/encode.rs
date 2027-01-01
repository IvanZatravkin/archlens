use crate::encode::{revision, sorted_by};
use crate::facts::cmp_ci;
use crate::model::CardBundle;
use archlens_core::js::number_to_string;
use indexmap::IndexMap;
use std::collections::HashMap;

use super::types::{CoverageFacts, CoverageFileFact, CoverageRevisionStatus, FileCoverageStatus};

fn coverage_revision(facts: &CoverageFacts) -> &str {
    facts.coverage_revision.as_deref().unwrap_or("undefined")
}

fn format_coverage_status_banner(facts: &CoverageFacts) -> String {
    if facts.coverage_missing {
        return "coverage missing (no coverage input via --inputs; showing size and churn only)"
            .to_string();
    }
    let not_loaded: u64 = facts.rows.iter().map(|r| r.not_loaded_files).sum();
    let rev_text = match facts.coverage_revision_status {
        CoverageRevisionStatus::Matched => {
            format!("coverage revision matched ({})", coverage_revision(facts))
        }
        CoverageRevisionStatus::Mismatch => {
            format!("coverage revision mismatch ({})", coverage_revision(facts))
        }
        _ => "coverage revision could not be checked against capture".to_string(),
    };
    format!("{rev_text}; {not_loaded} captured production files not loaded")
}

/// The hits, branch arms, unhit arms and status columns of a coverage file row.
fn coverage_cells(x: &CoverageFileFact) -> (String, String, String, &'static str) {
    let count = |n: Option<u64>| n.map_or_else(|| "-".to_string(), |n| n.to_string());
    let status = match x.status {
        FileCoverageStatus::Loaded => "loaded",
        FileCoverageStatus::NotLoaded => "not-loaded",
        FileCoverageStatus::Missing => "coverage-missing",
    };
    (
        x.hits.map_or_else(|| "-".to_string(), number_to_string),
        count(x.branch_arms),
        count(x.unhit_branch_arms),
        status,
    )
}

pub fn encode_coverage_text(facts: &CoverageFacts) -> String {
    let head_rev = revision(facts.head_revision.as_deref(), "head", 9);
    let banner = format_coverage_status_banner(facts);
    let mut lines = vec![
        format!(
            "# Coverage and churn board at {head_rev} ({banner}): {} production files across {} depth-{} folders.",
            facts.files.len(),
            facts.rows.len(),
            facts.folder_depth,
        ),
        format!(
            "# Tab-separated rows in path order: `path\\tfolder\\tlines\\thits\\tbranch_arms\\tunhit_branch_arms\\tchurn\\tstatus` (status = loaded | not-loaded | coverage-missing; churn = file touches in last {} commits).",
            facts.recent_commits_window,
        ),
    ];
    for x in &facts.files {
        let (hits, arms, unhit, status) = coverage_cells(x);
        lines.push(format!(
            "{}\t{}\t{}\t{hits}\t{arms}\t{unhit}\t{}\t{status}",
            x.path, x.folder, x.lines, x.churn
        ));
    }
    lines.join("\n") + "\n"
}

pub fn encode_coverage_cards(facts: &CoverageFacts) -> CardBundle {
    let rows = sorted_by(&facts.rows, |a, b| cmp_ci(&a.label, &b.label));
    let mut by_folder: HashMap<&str, Vec<&CoverageFileFact>> = rows
        .iter()
        .map(|r| (r.label.as_str(), Vec::new()))
        .collect();
    for x in &facts.files {
        if let Some(list) = by_folder.get_mut(x.folder.as_str()) {
            list.push(x);
        }
    }
    let banner = format_coverage_status_banner(facts);
    let cov_tag = if facts.coverage_missing {
        "coverage-missing".to_string()
    } else if facts.coverage_revision_status == CoverageRevisionStatus::Matched {
        format!("matched:{}", coverage_revision(facts))
    } else {
        "unchecked".to_string()
    };
    let mut index = vec![format!(
        "# V2 folder coverage and churn cards ({} folders; {banner}). Open cards/<folder>.txt for exact folder totals and per-file coverage/churn rows.",
        rows.len(),
    )];
    let mut cards = IndexMap::new();
    for r in rows {
        let name = &r.label;
        index.push(format!("cards/{name}.txt\t{name}"));
        let mut files = by_folder.get(name.as_str()).cloned().unwrap_or_default();
        files.sort_by(|a, b| {
            let hit = |x: &CoverageFileFact| x.hits.unwrap_or(0.0) > 0.0;
            hit(a)
                .cmp(&hit(b))
                .then_with(|| {
                    b.unhit_branch_arms
                        .unwrap_or(0)
                        .cmp(&a.unhit_branch_arms.unwrap_or(0))
                })
                .then_with(|| b.lines.cmp(&a.lines))
                .then_with(|| cmp_ci(&a.path, &b.path))
        });
        let mut lines = vec![format!(
            "folder={name} files={} not_loaded_files={} lines={} untested_lines={} not_loaded_lines={} cold_branches={} churn={} coverage={cov_tag}",
            r.files,
            r.not_loaded_files,
            r.lines,
            r.untested_lines,
            r.not_loaded_lines,
            r.cold_branches,
            r.churn,
        )];
        for x in files {
            let (hits, arms, unhit, status) = coverage_cells(x);
            lines.push(format!(
                "file\t{}\tlines={}\thits={hits}\tbranch_arms={arms}\tunhit_branch_arms={unhit}\tchurn={}\tstatus={status}",
                x.path, x.lines, x.churn
            ));
        }
        cards.insert(name.clone(), lines.join("\n") + "\n");
    }
    CardBundle {
        index: index.join("\n") + "\n",
        cards,
    }
}
