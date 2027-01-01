//! What the sections leave out: folders that get none because of their language, files of such a
//! language beside summarised ones, and files the analysis reported errors in.
//! Mirrors `src/summaries/uncovered.ts`.
//! @feature folder-summary-trees

use std::collections::{BTreeMap, BTreeSet, HashSet};

use super::facts::{is_excluded_section_path, physical_dir_of};
use super::model::SummariesInput;

const MAX_NAMED: usize = 20;

/// Source languages a summary is never written from.
fn unread_language(file: &str) -> Option<&'static str> {
    match file.rsplit_once('.')?.1 {
        "rs" => Some("Rust"),
        "py" => Some("Python"),
        "wgsl" => Some("WGSL"),
        "go" => Some("Go"),
        "rb" => Some("Ruby"),
        "java" => Some("Java"),
        _ => None,
    }
}

fn listed(names: &[&str]) -> String {
    let shown = names[..names.len().min(MAX_NAMED)].join(", ");
    match names.len().checked_sub(MAX_NAMED) {
        Some(more) if more > 0 => format!("{shown}, and {more} more"),
        _ => shown,
    }
}

// @topic summary-tree-encoding
pub fn uncovered_lines(
    input: &SummariesInput,
    summarised: &HashSet<&str>,
    inventory: &[String],
    diagnostics: &[String],
) -> Vec<String> {
    let mut roots: Vec<String> = input
        .module_roots
        .iter()
        .filter(|root| !root.is_empty())
        .cloned()
        .collect();
    roots.sort_by_key(|root| std::cmp::Reverse(root.len()));
    let sorted: BTreeSet<&str> = inventory.iter().map(String::as_str).collect();

    let mut folders: BTreeMap<String, BTreeSet<&str>> = BTreeMap::new();
    let mut files = Vec::new();
    for &file in &sorted {
        let Some(language) = unread_language(file) else {
            continue;
        };
        if is_excluded_section_path(file) {
            continue;
        }
        let dir = physical_dir_of(file, &roots, input.depth);
        if summarised.contains(dir.as_str()) {
            files.push(file);
        } else {
            folders.entry(dir).or_default().insert(language);
        }
    }
    let failed: Vec<&str> = sorted
        .iter()
        .copied()
        .filter(|file| {
            diagnostics.iter().any(|diagnostic| {
                diagnostic
                    .strip_prefix(file)
                    .is_some_and(|rest| rest.starts_with(':'))
            })
        })
        .collect();

    let mut lines = Vec::new();
    if !folders.is_empty() {
        let named: Vec<String> = folders
            .iter()
            .map(|(dir, languages)| {
                let languages: Vec<&str> = languages.iter().copied().collect();
                format!("{dir} ({})", languages.join(", "))
            })
            .collect();
        let named: Vec<&str> = named.iter().map(String::as_str).collect();
        lines.push(format!(
            "No summary for {} folder(s), only JavaScript and TypeScript are read: {}",
            folders.len(),
            listed(&named)
        ));
    }
    if !files.is_empty() {
        lines.push(format!(
            "Not read in summarised folders: {}",
            listed(&files)
        ));
    }
    if !failed.is_empty() {
        lines.push(format!("Read with errors: {}", listed(&failed)));
    }
    lines
}
