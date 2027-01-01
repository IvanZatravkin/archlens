use super::check::{OutcomeEntry, PairedOutcomeEntry, explicit_suite_of, suite_key_of};
use crate::checker::source_path_of;
use crate::resolution::measured::{revision_detail_of, revision_status_of};
use crate::resolution::{non_null, truthy_text};
use archlens_core::connectors::model::{ConnectorResult, GatesFacts, RevisionCheck};
use archlens_core::{ReviewViewsData, as_measured_list};
use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::{FlowSide, InputRevisionStatus};
use archlens_report_model::sections::{
    OutcomeChangeKind, OutcomeSideState, OutcomeSource, ReportOutcomeCell,
    ReportOutcomeMissingInput, ReportOutcomeRow, ReportOutcomes,
};
use indexmap::IndexMap;
use std::cmp::Reverse;

/// `facts.sourcePath`, on the facts types that declare one.
type FactsPath<F> = fn(&F) -> Option<&str>;

struct Source<'a, F> {
    kind: OutcomeSource,
    facts_path: FactsPath<F>,
    base: Vec<&'a ConnectorResult<F>>,
    head: Vec<&'a ConnectorResult<F>>,
}

fn gates_path(facts: &GatesFacts) -> Option<&str> {
    facts.source_path.as_deref()
}

fn path_of<F>(result: &ConnectorResult<F>, facts_path: FactsPath<F>) -> Option<String> {
    source_path_of(result, result.facts.as_ref().and_then(facts_path)).filter(|p| !p.is_empty())
}

fn missing_reason_of<F>(result: &ConnectorResult<F>, kind: OutcomeSource) -> String {
    let kind = kind.as_str();
    if result.facts.is_some() {
        return format!("not listed in {kind}");
    }
    result
        .status_lines
        .iter()
        .find(|l| l.starts_with("Missing input:"))
        .or_else(|| result.checks.missing_inputs.first().map(|m| &m.impact))
        .cloned()
        .unwrap_or_else(|| format!("{kind} input unavailable"))
}

fn severity(status: &str) -> u8 {
    match status {
        "mismatch" => 3,
        "missing" => 2,
        "unchecked" => 1,
        _ => 0,
    }
}

/// The first result with the worst revision check.
fn worst_revision<'a, F>(results: &[&'a ConnectorResult<F>]) -> Option<&'a RevisionCheck> {
    results
        .iter()
        .min_by_key(|r| Reverse(severity(&r.checks.revision.status)))
        .map(|r| &r.checks.revision)
}

fn not_measured(
    source_path: Option<String>,
    revision_status: InputRevisionStatus,
    revision_detail: String,
    missing_reason: String,
) -> ReportOutcomeCell {
    ReportOutcomeCell {
        state: OutcomeSideState::NotMeasured,
        detail: None,
        source_path,
        revision_status,
        revision_detail: Some(revision_detail),
        missing_reason: Some(missing_reason),
    }
}

fn missing_cell_from_results<F>(
    results: &[&ConnectorResult<F>],
    source: &Source<F>,
    check_failures: bool,
) -> ReportOutcomeCell {
    let kind = source.kind.as_str();
    let Some(worst) = worst_revision(results) else {
        return not_measured(
            None,
            InputRevisionStatus::MissingInput,
            format!("no {kind} input"),
            format!("no {kind} input for this side"),
        );
    };
    let paths: indexmap::IndexSet<String> = results
        .iter()
        .filter_map(|r| path_of(r, source.facts_path))
        .collect();
    let failed: Vec<String> = results
        .iter()
        .filter(|r| check_failures && r.facts.is_none())
        .map(|r| missing_reason_of(r, source.kind))
        .collect();
    let reason = if failed.is_empty() {
        format!("not listed in {kind}")
    } else {
        failed.join("; ")
    };
    not_measured(
        (!paths.is_empty()).then(|| paths.into_iter().collect::<Vec<_>>().join(", ")),
        revision_status_of(worst),
        revision_detail_of(Some(worst), &format!("no {kind} input")),
        reason,
    )
}

fn missing_cell_for_row<'a, F>(
    results: &[&'a ConnectorResult<F>],
    other: Option<&OutcomeEntry>,
    source: &Source<F>,
    attributed: &mut Vec<&'a ConnectorResult<F>>,
    explicit: bool,
) -> ReportOutcomeCell {
    let Some(worst) = worst_revision(results) else {
        return missing_cell_from_results(results, source, true);
    };
    if let Some(key) = other.map(|o| &o.suite_key).filter(|k| !k.is_empty()) {
        let matching: Vec<_> = results
            .iter()
            .copied()
            .filter(|r| {
                let facts_path = r.facts.as_ref().and_then(source.facts_path);
                suite_key_of(r, facts_path, explicit) == *key
            })
            .collect();
        // A key shared by several sources on this side cannot say which one is missing, so none is
        // attributed.
        if let [only] = matching[..] {
            if only.facts.is_none() {
                attributed.push(only);
            }
            return missing_cell_from_results(&matching, source, true);
        }
        if explicit {
            let missing = format!("no input for suite {key}");
            return not_measured(
                None,
                InputRevisionStatus::MissingInput,
                missing.clone(),
                missing,
            );
        }
    }
    let loaded: Vec<_> = results
        .iter()
        .copied()
        .filter(|r| r.facts.is_some())
        .collect();
    if !loaded.is_empty() {
        return missing_cell_from_results(&loaded, source, false);
    }
    let kind = source.kind.as_str();
    not_measured(
        None,
        revision_status_of(worst),
        revision_detail_of(Some(worst), &format!("no {kind} input")),
        format!("no matching {kind} input"),
    )
}

fn cell_from_entry(entry: &OutcomeEntry, kind: OutcomeSource) -> ReportOutcomeCell {
    let OutcomeEntry { item, result, .. } = entry;
    let facts_path = result
        .facts
        .as_ref()
        .and_then(|f| f.get("sourcePath")?.as_str());
    ReportOutcomeCell {
        state: item.state,
        detail: item.detail.clone().filter(|d| !d.is_empty()),
        source_path: source_path_of(result, facts_path).filter(|p| !p.is_empty()),
        revision_status: revision_status_of(&result.checks.revision),
        revision_detail: Some(revision_detail_of(
            Some(&result.checks.revision),
            &format!("no {} input", kind.as_str()),
        )),
        missing_reason: (item.state == OutcomeSideState::NotMeasured).then(|| "skipped".into()),
    }
}

fn change_of(before: OutcomeSideState, after: OutcomeSideState) -> OutcomeChangeKind {
    use OutcomeSideState::{Fail, NotMeasured, Pass};
    match (before, after) {
        (NotMeasured, _) | (_, NotMeasured) => OutcomeChangeKind::NotMeasured,
        (Pass, Fail) => OutcomeChangeKind::Regressed,
        (Fail, Pass) => OutcomeChangeKind::Improved,
        _ => OutcomeChangeKind::Unchanged,
    }
}

fn resolve_source<F>(
    source: Source<F>,
    pairs: &[PairedOutcomeEntry],
    rows: &mut Vec<ReportOutcomeRow>,
    missing_inputs: &mut Vec<ReportOutcomeMissingInput>,
) {
    let kind = source.kind;
    if pairs.is_empty() {
        rows.push(ReportOutcomeRow {
            id: kind.as_str().into(),
            kind,
            label: kind.as_str().into(),
            before: missing_cell_from_results(&source.base, &source, true),
            after: missing_cell_from_results(&source.head, &source, true),
            change: OutcomeChangeKind::NotMeasured,
        });
        return;
    }

    let mut attributed = Vec::new();
    let suited =
        |results: &[&ConnectorResult<F>]| results.iter().any(|r| explicit_suite_of(r).is_some());
    let explicit = suited(&source.base) && suited(&source.head);
    for pair in pairs {
        let (b, h) = (pair.before.as_ref(), pair.after.as_ref());
        let before = match b {
            Some(entry) => cell_from_entry(entry, kind),
            None => missing_cell_for_row(&source.base, h, &source, &mut attributed, explicit),
        };
        let after = match h {
            Some(entry) => cell_from_entry(entry, kind),
            None => missing_cell_for_row(&source.head, b, &source, &mut attributed, explicit),
        };
        rows.push(ReportOutcomeRow {
            id: pair.id.clone(),
            kind,
            label: h
                .or(b)
                .map_or_else(|| pair.id.clone(), |e| e.item.label.clone()),
            change: change_of(before.state, after.state),
            before,
            after,
        });
    }

    for (side, results) in [
        (FlowSide::Base, &source.base),
        (FlowSide::Head, &source.head),
    ] {
        for r in results {
            if r.facts.is_some() || attributed.iter().any(|a| std::ptr::eq(*a, *r)) {
                continue;
            }
            missing_inputs.push(ReportOutcomeMissingInput {
                side,
                kind,
                source_path: path_of(r, source.facts_path),
                revision_status: revision_status_of(&r.checks.revision),
                revision_detail: Some(revision_detail_of(
                    Some(&r.checks.revision),
                    "no trace-spans input",
                ))
                .filter(|d| !d.is_empty()),
                reason: missing_reason_of(r, kind),
            });
        }
    }
}

pub(super) fn resolve_outcomes(
    spec: &RawMap,
    data: &ReviewViewsData,
    paired: &IndexMap<OutcomeSource, Vec<PairedOutcomeEntry>>,
) -> ReportOutcomes {
    let mut rows = Vec::new();
    let mut missing_inputs = Vec::new();
    let sources = spec.get("sources").and_then(Raw::as_list);
    for source in sources.into_iter().flat_map(|l| &l.items) {
        let pairs = |kind| paired.get(&kind).map_or(&[][..], Vec::as_slice);
        if source.as_str() == Some("test-results") {
            let results = data.test_results.as_ref();
            let kind = OutcomeSource::TestResults;
            resolve_source(
                Source {
                    kind,
                    facts_path: |_| None,
                    base: as_measured_list(results.and_then(|r| r.base.as_ref())),
                    head: as_measured_list(results.and_then(|r| r.head.as_ref())),
                },
                pairs(kind),
                &mut rows,
                &mut missing_inputs,
            );
        } else {
            let results = data.gates.as_ref();
            let kind = OutcomeSource::Gates;
            resolve_source(
                Source {
                    kind,
                    facts_path: gates_path,
                    base: as_measured_list(results.and_then(|r| r.base.as_ref())),
                    head: as_measured_list(results.and_then(|r| r.head.as_ref())),
                },
                pairs(kind),
                &mut rows,
                &mut missing_inputs,
            );
        }
    }
    ReportOutcomes {
        title: non_null(spec, "title")
            .map_or_else(|| "Outcome check".into(), |v| js_string(Some(v))),
        caption: truthy_text(spec, "caption"),
        rows,
        missing_inputs,
    }
}
