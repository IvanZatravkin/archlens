use std::collections::HashMap;

use archlens_core::connectors::model::{ConnectorResult, GatesFacts, TestResultsFacts};
use archlens_core::js;
use indexmap::{IndexMap, IndexSet};
use serde::Serialize;

use crate::checker::source_path_of;
use archlens_report_model::sections::{OutcomeSideState, OutcomeSource};

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExtractedOutcomeItem {
    pub id: String,
    pub label: String,
    pub state: OutcomeSideState,
    pub detail: Option<String>,
}

// @topic external-input-connectors
#[derive(Clone, Debug)]
pub struct OutcomeEntry {
    pub item: ExtractedOutcomeItem,
    /// `res.facts` and `res.checks` of the input the item came from, untyped across the sources.
    pub result: ConnectorResult<serde_json::Value>,
    pub suite_key: String,
    pub source_label: String,
}

// @topic external-input-connectors
#[derive(Clone, Debug)]
pub struct PairedOutcomeEntry {
    pub id: String,
    pub before: Option<OutcomeEntry>,
    pub after: Option<OutcomeEntry>,
}

// @topic external-input-connectors
pub fn suite_basename(source_path: Option<&str>) -> String {
    let path = source_path.unwrap_or_default().replace('\\', "/");
    let path = path.trim_end_matches('/');
    path.rsplit('/').next().unwrap_or_default().to_string()
}

// @topic external-input-connectors
pub fn explicit_suite_of<F>(result: &ConnectorResult<F>) -> Option<String> {
    result
        .checks
        .inputs
        .first()
        .and_then(|input| input.suite.clone())
}

// @topic external-input-connectors
/// Explicit suite ids key a kind's sources only when both sides set them; otherwise every source
/// keys by basename.
pub fn uses_explicit_suites<F>(base: &[ConnectorResult<F>], head: &[ConnectorResult<F>]) -> bool {
    let suited = |side: &[ConnectorResult<F>]| side.iter().any(|r| explicit_suite_of(r).is_some());
    suited(base) && suited(head)
}

// @topic external-input-connectors
pub fn suite_key_of<F>(
    result: &ConnectorResult<F>,
    facts_source_path: Option<&str>,
    explicit: bool,
) -> String {
    if explicit {
        explicit_suite_of(result).unwrap_or_default()
    } else {
        suite_basename(source_path_of(result, facts_source_path).as_deref())
    }
}

/// What a connector's facts contribute to outcomes.
pub(super) trait OutcomeFacts: Clone + Serialize {
    fn items(&self) -> Vec<ExtractedOutcomeItem>;
    fn source_path(&self) -> Option<&str>;
}

impl OutcomeFacts for TestResultsFacts {
    fn items(&self) -> Vec<ExtractedOutcomeItem> {
        self.suites
            .iter()
            .map(|s| {
                let state = match s.status.as_str() {
                    "passed" => OutcomeSideState::Pass,
                    "failed" => OutcomeSideState::Fail,
                    _ => OutcomeSideState::NotMeasured,
                };
                let mut parts = vec![format!("{}/{} passed", s.passed_tests, s.total_tests)];
                if s.failed_tests != 0 {
                    parts.push(format!("{} failed", s.failed_tests));
                }
                if s.skipped_tests != 0 {
                    parts.push(format!("{} skipped", s.skipped_tests));
                }
                ExtractedOutcomeItem {
                    id: s.file.clone(),
                    label: s.file.clone(),
                    state,
                    detail: Some(parts.join(", ")),
                }
            })
            .collect()
    }

    fn source_path(&self) -> Option<&str> {
        None
    }
}

impl OutcomeFacts for GatesFacts {
    fn items(&self) -> Vec<ExtractedOutcomeItem> {
        self.gates
            .iter()
            .map(|g| ExtractedOutcomeItem {
                id: g.id.clone(),
                label: match &g.label {
                    Some(label) if !label.is_empty() && *label != g.id => {
                        format!("{label} ({})", g.id)
                    }
                    Some(label) => label.clone(),
                    None => g.id.clone(),
                },
                state: if g.passed {
                    OutcomeSideState::Pass
                } else {
                    OutcomeSideState::Fail
                },
                detail: g.detail.clone().filter(|d| !d.is_empty()),
            })
            .collect()
    }

    fn source_path(&self) -> Option<&str> {
        self.source_path.as_deref()
    }
}

fn path_of<F: OutcomeFacts>(result: &ConnectorResult<F>) -> Option<String> {
    let facts = result.facts.as_ref().and_then(OutcomeFacts::source_path);
    source_path_of(result, facts)
}

fn key_of<F: OutcomeFacts>(result: &ConnectorResult<F>, explicit: bool) -> String {
    let facts = result.facts.as_ref().and_then(OutcomeFacts::source_path);
    suite_key_of(result, facts, explicit)
}

fn untyped<F: OutcomeFacts>(result: &ConnectorResult<F>) -> ConnectorResult<serde_json::Value> {
    ConnectorResult {
        schema_version: result.schema_version,
        connector_id: result.connector_id.clone(),
        facts: result
            .facts
            .as_ref()
            .and_then(|f| serde_json::to_value(f).ok()),
        checks: result.checks.clone(),
        status_lines: result.status_lines.clone(),
    }
}

fn collect_side<F: OutcomeFacts>(
    results: &[ConnectorResult<F>],
    featured: Option<&[String]>,
    explicit: bool,
) -> Vec<OutcomeEntry> {
    let mut out = Vec::new();
    for result in results {
        let Some(facts) = &result.facts else { continue };
        let source = path_of(result);
        let suite_key = key_of(result, explicit);
        let source_label = source
            .filter(|s| !js::js_trim(s).is_empty())
            .unwrap_or_else(|| "<unspecified source>".into());
        let result = untyped(result);
        for item in facts.items() {
            if featured.is_some_and(|ids| !ids.contains(&item.id)) {
                continue;
            }
            out.push(OutcomeEntry {
                item,
                result: result.clone(),
                suite_key: suite_key.clone(),
                source_label: source_label.clone(),
            });
        }
    }
    out
}

/// Explicit suite ids on one side only: the sides cannot be keyed the same way, so the check fails
/// and names both.
fn explicit_suite_mismatch<F: OutcomeFacts>(
    kind: OutcomeSource,
    base: &[ConnectorResult<F>],
    head: &[ConnectorResult<F>],
) -> Option<String> {
    if base.is_empty() || head.is_empty() {
        return None;
    }
    let suited = |side: &[ConnectorResult<F>]| side.iter().any(|r| explicit_suite_of(r).is_some());
    let (base_suited, head_suited) = (suited(base), suited(head));
    if base_suited == head_suited {
        return None;
    }
    let (suited_side, suited, other_side, other) = if base_suited {
        ("base", base, "head", head)
    } else {
        ("head", head, "base", base)
    };
    let describe = |results: &[ConnectorResult<F>], with_suite: bool| {
        results
            .iter()
            .filter(|r| explicit_suite_of(r).is_some() == with_suite)
            .map(|r| {
                let path = path_of(r)
                    .map(|p| js::js_trim(&p).to_string())
                    .filter(|p| !p.is_empty())
                    .unwrap_or_else(|| "<unspecified source>".into());
                match explicit_suite_of(r).filter(|id| !id.is_empty()) {
                    Some(id) => format!("{path} (suite \"{id}\")"),
                    None => path,
                }
            })
            .collect::<Vec<_>>()
            .join(", ")
    };
    let kind = kind.as_str();
    Some(format!(
        "{kind} inputs set \"suite\" at {suited_side} ({}) but not at {other_side} ({}); set \"suite\" on every {kind} input on both sides, or on neither",
        describe(suited, true),
        describe(other, false)
    ))
}

/// Positions of the entries with each id, in first-seen order.
fn by_id(entries: &[OutcomeEntry]) -> IndexMap<&str, Vec<usize>> {
    let mut out: IndexMap<&str, Vec<usize>> = IndexMap::new();
    for (i, entry) in entries.iter().enumerate() {
        out.entry(&entry.item.id).or_default().push(i);
    }
    out
}

/// Fails ids that occur twice under one suite key on one side.
fn repeated_ids(
    kind: &str,
    side: &str,
    entries: &[OutcomeEntry],
    invalid: &mut IndexSet<String>,
    problems: &mut Vec<String>,
) {
    let mut groups: IndexMap<(&str, &str), Vec<&OutcomeEntry>> = IndexMap::new();
    for entry in entries {
        groups
            .entry((&entry.suite_key, &entry.item.id))
            .or_default()
            .push(entry);
    }
    for ((suite_key, id), group) in groups {
        if group.len() < 2 {
            continue;
        }
        invalid.insert(id.to_string());
        let sources: IndexSet<&str> = group.iter().map(|e| e.source_label.as_str()).collect();
        let sources: Vec<&str> = sources.into_iter().collect();
        problems.push(if sources.len() > 1 {
            format!(
                "ambiguous {kind} id \"{id}\" at {side}: appears in multiple sources sharing suite key \"{suite_key}\" ({})",
                sources.join(", ")
            )
        } else {
            format!(
                "ambiguous {kind} id \"{id}\" at {side}: appears {} times in {}",
                group.len(),
                sources[0]
            )
        });
    }
}

/// Matches entries by id and suite while preserving the first-seen id order.
fn match_entries<F: OutcomeFacts>(
    kind: &str,
    base: &[ConnectorResult<F>],
    head: &[ConnectorResult<F>],
    base_entries: &[OutcomeEntry],
    head_entries: &[OutcomeEntry],
    explicit: bool,
) -> (
    Vec<bool>,
    HashMap<usize, usize>,
    IndexSet<String>,
    Vec<String>,
) {
    let mut invalid = IndexSet::new();
    let mut problems = Vec::new();
    repeated_ids(kind, "base", base_entries, &mut invalid, &mut problems);
    repeated_ids(kind, "head", head_entries, &mut invalid, &mut problems);

    let base_by_id = by_id(base_entries);
    let head_by_id = by_id(head_entries);
    let suite_keys = |side: &[ConnectorResult<F>]| -> IndexSet<String> {
        side.iter()
            .map(|r| key_of(r, explicit))
            .filter(|k| !k.is_empty())
            .collect()
    };
    let base_keys = suite_keys(base);
    let head_keys = suite_keys(head);
    let single_file_side = base.len() <= 1 || head.len() <= 1;
    // Explicit suites are declared identities: a differing suite is a different suite, never a
    // rename.
    let can_pair = |b: &OutcomeEntry, h: &OutcomeEntry| {
        b.suite_key == h.suite_key
            || (!explicit
                && single_file_side
                && !head_keys.contains(&b.suite_key)
                && !base_keys.contains(&h.suite_key))
    };

    let mut matched = vec![false; head_entries.len()];
    let mut head_for: HashMap<usize, usize> = HashMap::new();
    let ids: IndexSet<&str> = base_by_id
        .keys()
        .chain(head_by_id.keys())
        .copied()
        .collect();
    for id in ids {
        if invalid.contains(id) {
            continue;
        }
        let bases = base_by_id.get(id).map_or(&[][..], Vec::as_slice);
        let heads = head_by_id.get(id).map_or(&[][..], Vec::as_slice);
        if bases.len() <= 1 && heads.len() <= 1 {
            if let (Some(&b), Some(&h)) = (bases.first(), heads.first())
                && can_pair(&base_entries[b], &head_entries[h])
            {
                head_for.insert(b, h);
                matched[h] = true;
            }
            continue;
        }
        let head_by_suite: HashMap<&str, usize> = heads
            .iter()
            .map(|&h| (head_entries[h].suite_key.as_str(), h))
            .filter(|(key, _)| !key.is_empty())
            .collect();
        let mut unmatched = Vec::new();
        for &b in bases {
            let key = base_entries[b].suite_key.as_str();
            match head_by_suite.get(key).filter(|_| !key.is_empty()) {
                Some(&h) => {
                    head_for.insert(b, h);
                    matched[h] = true;
                }
                None => unmatched.push(b),
            }
        }
        let unmatched_heads: Vec<usize> = heads.iter().copied().filter(|&h| !matched[h]).collect();
        // An unmatched explicit suite on either side is a one-sided row, not an ambiguity.
        if !explicit && !unmatched.is_empty() && !unmatched_heads.is_empty() {
            invalid.insert(id.to_string());
            let sources = |entries: &[OutcomeEntry], at: &[usize]| {
                at.iter()
                    .map(|&i| entries[i].source_label.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            };
            problems.push(format!(
                "ambiguous {kind} id \"{id}\": cannot match suite keys across base ({}) and head ({})",
                sources(base_entries, &unmatched),
                sources(head_entries, &unmatched_heads)
            ));
        }
    }
    (matched, head_for, invalid, problems)
}

/// The paired rows, and every `outcomes` failure in the order it is reported.
pub(super) fn pair_source<F: OutcomeFacts>(
    kind: OutcomeSource,
    base: &[ConnectorResult<F>],
    head: &[ConnectorResult<F>],
    featured: Option<&[String]>,
) -> (Vec<PairedOutcomeEntry>, Vec<String>) {
    let explicit = uses_explicit_suites(base, head);
    let mut problems: Vec<String> = explicit_suite_mismatch(kind, base, head)
        .into_iter()
        .collect();
    let base_entries = collect_side(base, featured, explicit);
    let head_entries = collect_side(head, featured, explicit);
    let kind = kind.as_str();
    let (matched, head_for, invalid, mut matching_problems) =
        match_entries(kind, base, head, &base_entries, &head_entries, explicit);
    problems.append(&mut matching_problems);

    let mut pairs = Vec::new();
    for (i, b) in base_entries.iter().enumerate() {
        if invalid.contains(&b.item.id) {
            continue;
        }
        pairs.push(PairedOutcomeEntry {
            id: b.item.id.clone(),
            before: Some(b.clone()),
            after: head_for.get(&i).map(|&h| head_entries[h].clone()),
        });
    }
    for (h, entry) in head_entries.iter().enumerate() {
        if invalid.contains(&entry.item.id) || matched[h] {
            continue;
        }
        pairs.push(PairedOutcomeEntry {
            id: entry.item.id.clone(),
            before: None,
            after: Some(entry.clone()),
        });
    }

    let Some(featured) = featured else {
        return (pairs, problems);
    };
    let mut ordered = Vec::new();
    for id in featured {
        let before = ordered.len();
        ordered.extend(pairs.iter().filter(|p| &p.id == id).cloned());
        if ordered.len() == before {
            ordered.push(PairedOutcomeEntry {
                id: id.clone(),
                before: None,
                after: None,
            });
        }
    }
    (ordered, problems)
}
