use crate::facts::{build_context, cmp_ci, cmp_lower, cmp_str, folder_of, short_revision};
use archlens_core::connectors::istanbul_coverage::{
    extract_coverage_revision, resolve_coverage_entries,
};
use archlens_core::connectors::model::IstanbulFileCoverage;
use archlens_core::model::ReviewViewsData;
use archlens_core::workspace::folders::{
    DEFAULT_FOLDER_DEPTH, FolderResolver, ordered_chained_history,
};
use indexmap::IndexMap;
use std::collections::HashMap;

use crate::model::CoverageSource;

use super::types::{
    CoverageFacts, CoverageFileFact, CoverageFolderFact, CoverageOptions, CoverageRevisionStatus,
    CoverageTrackSpec, FileCoverageStatus, RECENT_COMMITS_WINDOW,
};

fn is_revision(s: &str) -> bool {
    (7..=40).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn coverage_revision_status(
    coverage_missing: bool,
    coverage_revision: Option<&String>,
    head_revision: Option<&String>,
    allow_revision_mismatch: bool,
) -> Result<CoverageRevisionStatus, String> {
    let mut status = CoverageRevisionStatus::Missing;
    if !coverage_missing {
        status = CoverageRevisionStatus::Unchecked;
        if let (Some(covered), Some(head)) = (coverage_revision, head_revision)
            && !covered.is_empty()
            && is_revision(head)
        {
            let lower = head.to_ascii_lowercase();
            status = if lower.starts_with(covered.as_str()) || covered.starts_with(&lower) {
                CoverageRevisionStatus::Matched
            } else if allow_revision_mismatch {
                CoverageRevisionStatus::Mismatch
            } else {
                return Err(format!(
                    "Coverage revision {covered} does not match capture head revision {}.",
                    short_revision(head)
                ));
            };
        }
    }
    Ok(status)
}

fn build_coverage_file_facts(
    sorted_paths: Vec<(&str, u64)>,
    churn_by_path: &HashMap<&str, u64>,
    folders: &FolderResolver,
    coverage_missing: bool,
    covered_by_path: &IndexMap<String, IstanbulFileCoverage>,
) -> Result<(Vec<CoverageFileFact>, IndexMap<String, CoverageFolderFact>), String> {
    let mut files: Vec<CoverageFileFact> = Vec::new();
    let mut totals: IndexMap<String, CoverageFolderFact> = IndexMap::new();

    for (path, lines) in sorted_paths {
        let folder = folder_of(folders, path);
        let churn = churn_by_path.get(path).copied().unwrap_or(0);
        let row = totals
            .entry(folder.clone())
            .or_insert_with(|| CoverageFolderFact {
                label: folder.clone(),
                ..CoverageFolderFact::default()
            });
        row.files += 1;
        row.lines += lines;
        row.churn += churn;

        let mut fact = CoverageFileFact {
            path: path.to_string(),
            folder,
            lines,
            status: FileCoverageStatus::Missing,
            hits: None,
            branch_arms: None,
            unhit_branch_arms: None,
            churn,
        };
        if coverage_missing {
            files.push(fact);
            continue;
        }

        let Some(entry) = covered_by_path.get(path) else {
            row.not_loaded_files += 1;
            row.not_loaded_lines += lines;
            row.untested_lines += lines;
            fact.status = FileCoverageStatus::NotLoaded;
            fact.hits = Some(0.0);
            fact.branch_arms = Some(0);
            fact.unhit_branch_arms = Some(0);
            files.push(fact);
            continue;
        };

        if let Some(what) = &entry.uncountable {
            return Err(format!("Coverage for {path} has {what}."));
        }

        // `fold` from 0.0: an empty `sum` of floats is -0.0.
        let functions = entry.f.as_ref().filter(|f| !f.is_empty());
        let counts = functions.or(entry.s.as_ref());
        let hits = counts
            .into_iter()
            .flat_map(IndexMap::values)
            .fold(0.0_f64, |a, b| a + b.unwrap_or(0.0));
        let arms = entry.b.iter().flat_map(IndexMap::values);
        let branch_arms = arms.clone().map(|a| a.len() as u64).sum::<u64>();
        let unhit = arms
            .map(|a| a.iter().filter(|&&v| v == Some(0.0)).count() as u64)
            .sum::<u64>();
        row.untested_lines += if hits == 0.0 { lines } else { 0 };
        row.cold_branches += if hits > 0.0 { unhit } else { 0 };
        fact.status = FileCoverageStatus::Loaded;
        fact.hits = Some(hits);
        fact.branch_arms = Some(branch_arms);
        fact.unhit_branch_arms = Some(unhit);
        files.push(fact);
    }

    Ok((files, totals))
}

// @topic external-input-connectors
pub fn build_coverage_facts(
    data: &ReviewViewsData,
    coverage_input: Option<CoverageSource<'_>>,
    options: CoverageOptions,
    folders: &FolderResolver,
) -> Result<CoverageFacts, String> {
    let coverage = match coverage_input {
        Some(CoverageSource::Input(input)) => Some(input),
        Some(CoverageSource::Result(result)) => result.facts.as_ref(),
        None => None,
    };
    let context = build_context(data, folders);
    let head_revision = context.capture_audit.head_revision.clone();
    let coverage_revision = extract_coverage_revision(coverage);
    let coverage_missing = coverage.is_none();
    let status = coverage_revision_status(
        coverage_missing,
        coverage_revision.as_ref(),
        head_revision.as_ref(),
        options.allow_revision_mismatch,
    )?;

    let events = ordered_chained_history(data);
    let mut churn_by_path: HashMap<&str, u64> = HashMap::new();
    for event in events
        .iter()
        .skip(events.len().saturating_sub(RECENT_COMMITS_WINDOW))
    {
        for f in &event.files {
            if let Some((&path, _)) = context.head_prod_files.get_key_value(f.path.as_str()) {
                *churn_by_path.entry(path).or_default() += 1;
            }
        }
    }

    let covered_by_path = coverage.map_or_else(IndexMap::new, |coverage| {
        let known = context
            .head_prod_files
            .keys()
            .map(|p| p.to_string())
            .collect();
        resolve_coverage_entries(coverage, Some(known))
    });

    let mut sorted_paths: Vec<(&str, u64)> = context
        .head_prod_files
        .iter()
        .map(|(&path, &lines)| (path, lines))
        .collect();
    sorted_paths.sort_by(|a, b| cmp_ci(a.0, b.0));
    let (files, totals) = build_coverage_file_facts(
        sorted_paths,
        &churn_by_path,
        folders,
        coverage_missing,
        &covered_by_path,
    )?;

    let mut rows: Vec<CoverageFolderFact> = totals.into_values().collect();
    rows.sort_by(|a, b| {
        b.lines
            .cmp(&a.lines)
            .then_with(|| cmp_lower(&a.label, &b.label))
            .then_with(|| cmp_str(&a.label, &b.label))
    });
    let track = |key: &str, label: &str, scale: &str| CoverageTrackSpec {
        key: key.to_string(),
        label: label.to_string(),
        scale: scale.to_string(),
    };
    let mut tracks = vec![track("lines", "production lines", "sqrt")];
    if !coverage_missing {
        tracks.push(track("untestedLines", "zero-hit file lines", "sqrt"));
        tracks.push(track("coldBranches", "cold tested branches", "sqrt"));
    }
    tracks.push(track("churn", "recent churn", "linear"));

    let not_loaded: u64 = rows.iter().map(|r| r.not_loaded_files).sum();
    let covered = coverage_revision.as_deref().unwrap_or("undefined");
    let head_short = short_revision(head_revision.as_deref().unwrap_or(""));
    let head_or_word = short_revision(head_revision.as_deref().unwrap_or("head"));
    let revision_note = match status {
        CoverageRevisionStatus::Missing => "Coverage: coverage missing (no coverage input via --inputs; showing production lines and recent churn only).".to_string(),
        CoverageRevisionStatus::Matched => format!(
            "Coverage revision: matched ({covered} matches capture head {head_short}; {not_loaded} captured production files not loaded)."
        ),
        CoverageRevisionStatus::Mismatch => format!(
            "Coverage revision: mismatch ({covered} does not match capture head {head_short}; {not_loaded} captured production files not loaded)."
        ),
        CoverageRevisionStatus::Unchecked => format!(
            "Coverage revision: could not be checked against capture head {head_or_word} ({not_loaded} captured production files not loaded)."
        ),
    };
    let notes = vec![
        format!(
            "Population: {} head production files in {} depth-{DEFAULT_FOLDER_DEPTH} folders at {head_or_word}.",
            files.len(),
            rows.len()
        ),
        revision_note,
    ];

    Ok(CoverageFacts {
        view: "V2".to_string(),
        head_revision,
        coverage_revision,
        coverage_revision_status: status,
        coverage_missing,
        sort_key: "lines_desc_then_label".to_string(),
        recent_commits_window: RECENT_COMMITS_WINDOW as u64,
        commits_count: events.len() as u64,
        folder_depth: DEFAULT_FOLDER_DEPTH,
        tracks,
        notes,
        rows,
        files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use archlens_core::connectors::model::CoverageInput;

    #[test]
    fn a_branch_that_is_not_a_list_stops_only_a_captured_file() {
        let side = serde_json::json!({"label": "x", "diagnostics": [], "scope": "repository",
            "inventory": [], "metrics": {"files": 1, "nodes": 0, "edges": 0, "calls": 0,
            "resolvedCalls": 0, "elapsedMs": 3}});
        let data: ReviewViewsData = serde_json::from_value(serde_json::json!({
            "schemaVersion": 3, "title": "t", "inventoryComplete": true, "note": "n",
            "artifacts": [{"path": "src/a.ts", "category": "code", "status": "added"}],
            "review": {
                "schemaVersion": 1, "toolVersion": "0", "title": "t", "fingerprint": "f",
                "base": side, "head": side, "nodes": [], "edges": [], "findings": [],
                "unknowns": {"base": [], "head": []}, "sources": {"base": {}, "head": {}},
                "summary": {"changedFiles": 1, "formattingOnly": 0, "changedSymbols": 0,
                    "addedEdges": 0, "removedEdges": 0, "impactedUnchanged": 0},
                "limitations": [],
                "files": [{"path": "src/a.ts", "status": "added", "formattingOnly": false,
                    "changedExports": [], "after": {"path": "src/a.ts", "hash": "h",
                    "semanticHash": "s", "lines": 2, "exports": {}, "test": false,
                    "generated": false}}],
            },
        }))
        .expect("a small review");
        let facts_with = |file: &str| {
            let entries = serde_json::from_value(serde_json::json!({
                file: {"f": [3], "b": [1, 0]},
            }))
            .expect("entries");
            let input = CoverageInput {
                entries,
                coverage_root: None,
                revision: None,
                source_path: None,
            };
            build_coverage_facts(
                &data,
                Some(CoverageSource::Input(&input)),
                CoverageOptions::default(),
                &FolderResolver::new(&data),
            )
        };
        assert_eq!(
            facts_with("src/a.ts").err().as_deref(),
            Some("Coverage for src/a.ts has a branch that is not a list.")
        );
        assert!(facts_with("src/other.ts").is_ok());
    }
}
