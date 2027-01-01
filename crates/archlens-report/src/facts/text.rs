use super::ReportFacts;
use super::changes::side_lines;
use super::gaps::push_gaps;
use super::measured::push_measured;
use super::rust::push_rust;
use super::side::{Loc, SIDES, context_alias, snapshot};
use archlens_change::execution_queries::changed_placements;
use archlens_core::ExecutionProcedure;
use archlens_report_model::doc::ReportFileError;
use archlens_report_model::records::{ChangeStatus, ChangedFile, FlowSide};
use archlens_types::languages::facts_language;
use indexmap::{IndexMap, IndexSet};

const RANGES_SHOWN: usize = 12;

/// Compact text an agent reads before writing a report: the binding header, contexts and the line
/// that creates each, messages `mN`, procedures whose context membership changed, changed files by
/// category, and analysis gaps.
pub fn render_facts_text(
    facts: &ReportFacts<'_>,
    project: Option<&str>,
) -> Result<String, ReportFileError> {
    let data = facts.data;
    let review = &data.review;
    let mut out = Vec::new();
    // One revision on both sides (no --base): there is no change to count, so the header names the
    // revision only.
    match (&review.base.revision, &review.head.revision) {
        (Some(base), Some(head)) if base == head => {
            out.push(format!("revision: {head}"));
            out.push(format!("fingerprint: {}", review.fingerprint));
        }
        _ => {
            let hunks = || facts.changed.iter().flat_map(|c| &c.hunks);
            let plus: usize = hunks().map(|h| h.added.len()).sum();
            let minus: usize = hunks().map(|h| h.deleted.len()).sum();
            out.push(format!(
                "baseRevision: {}",
                super::rust::revision_or_directory(review.base.revision.as_deref())
            ));
            out.push(format!(
                "headRevision: {}",
                super::rust::revision_or_directory(review.head.revision.as_deref())
            ));
            out.push(format!("fingerprint: {}", review.fingerprint));
            out.push(format!(
                "{} files changed, +{plus} −{minus}",
                facts.changed.len()
            ));
        }
    }
    push_contexts_and_messages(&mut out, facts);
    push_placements(&mut out, facts);
    let languages = push_changed_files(&mut out, facts);
    push_gaps(&mut out, facts, &languages, project);
    push_measured(&mut out, data);
    push_rust(&mut out, data)?;
    Ok(out.join("\n") + "\n")
}

fn at(location: Option<(&str, u32)>) -> String {
    location.map_or_else(
        || "unknown".to_owned(),
        |(file, line)| format!("{file}:{line}"),
    )
}

fn set(items: &[String]) -> String {
    let joined = items.join(",");
    format!("[{}]", if joined.is_empty() { "-" } else { &joined })
}

fn push_contexts_and_messages(out: &mut Vec<String>, facts: &ReportFacts<'_>) {
    for side in SIDES {
        let contexts: Vec<String> = snapshot(facts.data, side)
            .into_iter()
            .flat_map(|snapshot| &snapshot.contexts)
            .map(|c| {
                format!(
                    "{} ({}, entry {}, created at {})",
                    context_alias(c),
                    c.kind,
                    c.entry_file,
                    at(c.location.as_ref().map(|l| (l.file.as_str(), l.line))),
                )
            })
            .collect();
        let listed = if contexts.is_empty() {
            "none".to_owned()
        } else {
            contexts.join("; ")
        };
        out.push(format!("contexts at {}: {listed}", side.as_str()));
    }
    for side in SIDES {
        let messages = &facts.side(side).messages;
        out.push(format!("messages at {}: {}", side.as_str(), messages.len()));
        let loc = |l: &Option<Loc>| at(l.as_ref().map(|l| (l.file.as_str(), l.line)));
        for m in messages {
            out.push(format!(
                "  {} {} -> {} {}  send {}  receive {}",
                m.alias,
                m.from.as_deref().unwrap_or("undefined"),
                m.to.as_deref().unwrap_or("undefined"),
                m.link.movement,
                loc(&m.send),
                loc(&m.receive),
            ));
        }
    }
}

fn push_placements(out: &mut Vec<String>, facts: &ReportFacts<'_>) {
    let execution = facts.data.execution.as_ref();
    let placements = execution.map(changed_placements).unwrap_or_default();
    let names: IndexMap<&str, &ExecutionProcedure> = execution
        .into_iter()
        .flat_map(|ex| ex.base.procedures.iter().chain(&ex.head.procedures))
        .map(|p| (p.symbol_id.as_deref().unwrap_or(&p.id), p))
        .collect();
    let mut groups: IndexMap<String, IndexMap<&str, Vec<&str>>> = IndexMap::new();
    for p in &placements {
        let procedure = names.get(p.symbol_id.as_str());
        let file = procedure.map_or_else(
            || p.symbol_id.split('#').next().unwrap_or_default(),
            |p| p.file.as_str(),
        );
        let side = |before: bool| {
            let aliases: Vec<String> = p
                .memberships
                .iter()
                .filter(|m| if before { m.before } else { m.after })
                .map(|m| context_alias(&m.context))
                .collect();
            set(&aliases)
        };
        groups
            .entry(format!("{} -> {}", side(true), side(false)))
            .or_default()
            .entry(file)
            .or_default()
            .push(procedure.map_or(p.symbol_id.as_str(), |p| p.name.as_str()));
    }
    out.push(format!(
        "procedures whose context membership changed: {} (contexts base -> head)",
        placements.len()
    ));
    for (key, by_file) in &groups {
        out.push(format!("  {key}"));
        // Changed files first: they are the ones a report anchors.
        let mut files: Vec<_> = by_file.iter().collect();
        files.sort_by_key(|(file, _)| !facts.by_head.contains_key(**file));
        for (file, names) in files.iter().take(super::gaps::FILES_PER_GROUP) {
            out.push(super::gaps::file_names("    ", file, names));
        }
        if files.len() > super::gaps::FILES_PER_GROUP {
            out.push(format!(
                "    … {} more files (the review report's execution lists them all)",
                files.len() - super::gaps::FILES_PER_GROUP
            ));
        }
    }
}

/// `17-29, 41`: consecutive line numbers merged, capped so a large rewrite stays one line.
fn line_ranges(lines: &[u32]) -> String {
    let ranges: Vec<String> = lines
        .chunk_by(|a, b| a + 1 == *b)
        .map(|run| match run {
            [only] => only.to_string(),
            [first, .., last] => format!("{first}-{last}"),
            [] => unreachable!("chunks are never empty"),
        })
        .collect();
    let shown = ranges[..ranges.len().min(RANGES_SHOWN)].join(", ");
    if ranges.len() > RANGES_SHOWN {
        format!("{shown}, … {} more", ranges.len() - RANGES_SHOWN)
    } else {
        shown
    }
}

/// Lists the changed files and returns the limit note of each partly supported language among them.
fn push_changed_files(out: &mut Vec<String>, facts: &ReportFacts<'_>) -> IndexSet<&'static str> {
    let mut category: IndexMap<&str, &str> = facts
        .data
        .artifacts
        .iter()
        .map(|a| (a.path.as_str(), a.category.as_str()))
        .collect();
    let mut notes = IndexSet::new();
    for changed in facts.changed.iter().filter(|c| c.binary != Some(true)) {
        if let Some((language, note)) = facts_language(&changed.file) {
            category.insert(&changed.file, language);
            notes.extend(note);
        }
        if let Some((_, note)) = changed.previous_path.as_deref().and_then(facts_language) {
            notes.extend(note);
        }
    }
    let reached = |side: FlowSide, file: &str| {
        let aliases: Vec<String> = facts
            .side(side)
            .reach
            .iter()
            .filter(|(_, files)| files.contains(file))
            .map(|(alias, _)| alias.clone())
            .collect();
        set(&aliases)
    };
    out.push("changed files (status +added −deleted  contexts base -> head):".to_owned());
    let mut by_category: IndexMap<&str, Vec<&ChangedFile>> = IndexMap::new();
    for changed in &facts.changed {
        by_category
            .entry(category[changed.file.as_str()])
            .or_default()
            .push(changed);
    }
    for (name, files) in by_category {
        out.push(format!("  {name} ({})", files.len()));
        for c in files {
            let letter = match c.status {
                ChangeStatus::Added => "A",
                ChangeStatus::Modified => "M",
                ChangeStatus::Removed => "D",
            };
            let from = c
                .previous_path
                .as_ref()
                .map_or_else(String::new, |p| format!(" (from {p})"));
            out.push(format!(
                "    {letter} {}{from} {}  {} -> {}",
                c.file,
                c.stat,
                reached(FlowSide::Base, c.previous_path.as_ref().unwrap_or(&c.file)),
                reached(FlowSide::Head, &c.file),
            ));
            if archlens_report_model::changes::line_limit(Some(c)).is_some() {
                continue;
            }
            for side in [FlowSide::Head, FlowSide::Base] {
                let lines: Vec<u32> = side_lines(c, side).collect();
                if !lines.is_empty() {
                    out.push(format!(
                        "      {} lines {}",
                        side.as_str(),
                        line_ranges(&lines)
                    ));
                }
            }
        }
    }
    notes
}
