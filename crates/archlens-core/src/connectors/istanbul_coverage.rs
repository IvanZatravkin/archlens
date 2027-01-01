//! Istanbul coverage facts and their checks.

use std::sync::LazyLock;

use indexmap::{IndexMap, IndexSet};
use regex::Regex;
use serde_json::Value;

use super::checks::{
    CaptureContext, ContentCheckParams, RevisionComparisonInput, build_connector_result,
    build_content_check, captured_line_count_for, captured_path_set, compare_revisions,
    not_available_content_check,
};
use super::model::{
    ConnectorChecks, ConnectorResult, ContentCheck, CoverageInput, InputCheckEntry,
    IstanbulFileCoverage,
};
use crate::js::{js_trim, object_entries, to_lower_case, utf16_len};
use crate::util::slash;

pub const METADATA_KEYS: [&str; 4] = ["revision", "gitRevision", "commit", "sha"];

fn pattern(source: &str) -> Regex {
    Regex::new(source).expect("a fixed pattern compiles")
}

static UUID_RE: LazyLock<Regex> = LazyLock::new(|| {
    pattern("(?i-u)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
});
static HEX_SHA_RE: LazyLock<Regex> = LazyLock::new(|| pattern("(?i-u)^[0-9a-f]{7,40}$"));
static TAGGED_SHA_RE: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        "(?i-u)^(?:[a-z0-9._]+[-_])?(?:coverage|cov|rev|revision|commit|sha|git|head|master|main)[-_]([0-9a-f]{7,40})$",
    )
});
static PACKING_SUFFIX_RE: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i-u)(?:\.json|\.gz)+$"));

fn normalize_revision_candidate(value: &str) -> Option<String> {
    let trimmed = js_trim(value);
    if trimmed.is_empty() {
        return None;
    }
    Some(if HEX_SHA_RE.is_match(trimmed) {
        to_lower_case(trimmed)
    } else {
        trimmed.to_string()
    })
}

fn extract_embedded_coverage_revision(coverage: &CoverageInput) -> Option<String> {
    let declared = METADATA_KEYS
        .iter()
        .find_map(|&k| normalize_revision_candidate(coverage.entries.get(k)?.as_str()?));
    if declared.is_some() {
        return declared;
    }
    for hint in [&coverage.source_path, &coverage.coverage_root]
        .into_iter()
        .flatten()
    {
        let normalized = slash(hint);
        for raw_segment in normalized.split('/').rev().filter(|s| !s.is_empty()) {
            let segment = PACKING_SUFFIX_RE.replace(raw_segment, "");
            if segment.is_empty() || UUID_RE.is_match(&segment) {
                continue;
            }
            if HEX_SHA_RE.is_match(&segment) {
                return Some(to_lower_case(&segment));
            }
            if let Some(tagged) = TAGGED_SHA_RE.captures(&segment) {
                return Some(to_lower_case(&tagged[1]));
            }
        }
    }
    None
}

// @topic external-input-connectors
pub fn extract_coverage_revision(coverage: Option<&CoverageInput>) -> Option<String> {
    let coverage = coverage?;
    extract_embedded_coverage_revision(coverage).or_else(|| {
        let declared = js_trim(coverage.revision.as_deref()?);
        HEX_SHA_RE
            .is_match(declared)
            .then(|| to_lower_case(declared))
    })
}

/// The entries that are objects or arrays: JavaScript's `typeof` calls both `object`.
fn file_entries(entries: &IndexMap<String, Value>) -> impl Iterator<Item = (&String, &Value)> {
    object_entries(entries)
        .into_iter()
        .filter(|(_, entry)| entry.is_object() || entry.is_array())
}

fn entry_path(entry: &Value) -> Option<&str> {
    entry
        .get("path")
        .and_then(Value::as_str)
        .filter(|p| !p.is_empty())
}

fn without_dot_slash(path: &str) -> &str {
    path.strip_prefix("./").unwrap_or(path)
}

fn infer_coverage_root(
    entries: &IndexMap<String, Value>,
    known_paths: &IndexSet<String>,
) -> Option<String> {
    if known_paths.is_empty() {
        return None;
    }
    let mut sorted_known: Vec<&String> = known_paths.iter().collect();
    sorted_known.sort_by_key(|p| std::cmp::Reverse(utf16_len(p)));
    let mut prefix_counts: IndexMap<String, u64> = IndexMap::new();
    for (raw_key, entry) in file_entries(entries) {
        let norm = slash(entry_path(entry).unwrap_or(raw_key));
        if known_paths.contains(without_dot_slash(&norm)) {
            continue;
        }
        let prefix = sorted_known.iter().find_map(|p| {
            norm.strip_suffix(p.as_str())
                .filter(|prefix| prefix.ends_with('/'))
        });
        if let Some(prefix) = prefix {
            *prefix_counts.entry(prefix.to_string()).or_default() += 1;
        }
    }
    let mut best: Option<String> = None;
    let mut best_count = 0;
    for (prefix, count) in prefix_counts {
        let shorter_tie = count == best_count
            && best
                .as_ref()
                .is_some_and(|b| utf16_len(&prefix) < utf16_len(b));
        if count > best_count || shorter_tie {
            best = Some(prefix);
            best_count = count;
        }
    }
    best
}

/// The prefix coverage paths carry before the repository-relative part; empty when there is none.
fn coverage_prefix(coverage: &CoverageInput, known: &IndexSet<String>) -> String {
    match coverage.coverage_root.as_deref().filter(|r| !r.is_empty()) {
        Some(root) => format!("{}/", slash(root).trim_end_matches('/')),
        None => infer_coverage_root(&coverage.entries, known).unwrap_or_default(),
    }
}

fn record<'a, T>(
    value: Option<&'a Value>,
    read: impl Fn(&'a Value) -> Option<T>,
) -> Option<IndexMap<String, T>> {
    // Counts written as an array are keyed by index, as `Object.entries` keys them.
    let entries: Vec<(String, &Value)> = match value? {
        Value::Object(map) => object_entries(map)
            .into_iter()
            .map(|(k, v)| (k.clone(), v))
            .collect(),
        Value::Array(items) => items
            .iter()
            .enumerate()
            .map(|(i, v)| (i.to_string(), v))
            .collect(),
        _ => return None,
    };
    Some(
        entries
            .into_iter()
            .filter_map(|(k, v)| Some((k, read(v)?)))
            .collect(),
    )
}

// @topic external-input-connectors
/// Keep the function map keys until each location has its own counter. File totals
/// also accept booleans and statement counts, neither of which measures a function.
pub fn function_counts(entry: &Value) -> impl Iterator<Item = (&Value, Option<u64>)> {
    let counts = record(entry.get("f"), Value::as_u64).unwrap_or_default();
    record(entry.get("fnMap"), Some)
        .unwrap_or_default()
        .into_iter()
        .map(move |(key, function)| (function, counts.get(&key).copied()))
}

/// The typed part of an entry. A count that is not a number stays in place as `None`: it adds
/// nothing to a sum and is not an unhit arm, but it still counts as a function or arm. `true`
/// adds one, as it does in JavaScript.
fn file_coverage(entry: &Value) -> IstanbulFileCoverage {
    IstanbulFileCoverage {
        path: entry
            .get("path")
            .and_then(Value::as_str)
            .map(str::to_string),
        s: record(entry.get("s"), |v| Some(count(v))),
        f: record(entry.get("f"), |v| Some(count(v))),
        b: record(entry.get("b"), |arms| {
            Some(arms.as_array()?.iter().map(count).collect())
        }),
        uncountable: uncountable(entry).map(str::to_string),
    }
}

/// TypeScript stops on a branch that is not a list, and joins a count that is text, a list or an
/// object onto the sum as text.
fn uncountable(entry: &Value) -> Option<&'static str> {
    // `Object.values` gives the characters of a string.
    let text =
        |value: Option<&Value>| matches!(value, Some(Value::String(text)) if !text.is_empty());
    let arms = entry.get("b");
    if text(arms) || values(arms).iter().any(|arm| !arm.is_array()) {
        return Some("a branch that is not a list");
    }
    // Hits are the function counts, or the statement counts where there are none.
    let functions = entry.get("f");
    let counts = if text(functions) || !values(functions).is_empty() {
        functions
    } else {
        entry.get("s")
    };
    let joined = |count: &&Value| count.is_string() || count.is_array() || count.is_object();
    (text(counts) || values(counts).iter().any(joined)).then_some("a count that is not a number")
}

fn count(value: &Value) -> Option<f64> {
    match value {
        Value::Bool(true) => Some(1.0),
        other => other.as_f64(),
    }
}

// @topic external-input-connectors
pub fn resolve_coverage_entries(
    coverage: &CoverageInput,
    known_paths: Option<Vec<String>>,
) -> IndexMap<String, IstanbulFileCoverage> {
    let known: IndexSet<String> = known_paths.iter().flatten().map(|p| slash(p)).collect();
    let prefix = coverage_prefix(coverage, &known);
    let mut by_path = IndexMap::new();
    for (raw_key, entry) in file_entries(&coverage.entries) {
        for candidate in [Some(raw_key.as_str()), entry_path(entry)]
            .into_iter()
            .flatten()
            .filter(|c| !c.is_empty())
        {
            let norm = slash(candidate);
            let relative = if prefix.is_empty() {
                Some(without_dot_slash(&norm))
            } else {
                norm.strip_prefix(&prefix)
            };
            if let Some(relative) = relative {
                by_path.insert(relative.to_string(), file_coverage(entry));
            }
        }
    }
    by_path
}

/// `Object.values` of an object or an array; nothing for any other value.
fn values(value: Option<&Value>) -> Vec<&Value> {
    match value {
        Some(Value::Object(map)) => map.values().collect(),
        Some(Value::Array(items)) => items.iter().collect(),
        _ => Vec::new(),
    }
}

fn line_spans_in_entry(entry: &Value) -> Vec<&Value> {
    let mut spans = values(entry.get("statementMap"));
    for function in values(entry.get("fnMap")) {
        spans.extend(["loc", "decl"].iter().filter_map(|&k| function.get(k)));
    }
    for branch in values(entry.get("branchMap")) {
        spans.extend(branch.get("loc"));
        if let Some(locations) = branch.get("locations").and_then(Value::as_array) {
            spans.extend(locations);
        }
    }
    spans
}

fn lines_fit_in_file(entry: &Value, line_count: u64) -> bool {
    line_spans_in_entry(entry).iter().all(|span| {
        ["start", "end"].iter().all(|&end| {
            span.get(end)
                .and_then(|position| position.get("line"))
                .and_then(Value::as_f64)
                .is_none_or(|line| line >= 1.0 && line <= line_count as f64)
        })
    })
}

// @topic external-input-connectors
pub fn coverage_files<'a>(
    coverage: &'a CoverageInput,
    known: &IndexSet<String>,
) -> impl Iterator<Item = (String, &'a Value)> + use<'a> {
    let prefix = coverage_prefix(coverage, known);
    file_entries(&coverage.entries).map(move |(raw_key, entry)| {
        let norm = slash(entry_path(entry).unwrap_or(raw_key));
        let relative = if prefix.is_empty() {
            without_dot_slash(&norm)
        } else {
            norm.strip_prefix(&prefix).unwrap_or(&norm)
        };
        (relative.to_string(), entry)
    })
}

fn check_coverage_content(
    coverage: &CoverageInput,
    context: Option<&CaptureContext>,
) -> ContentCheck {
    let known = captured_path_set(context);
    if known.is_empty() {
        return not_available_content_check(None);
    }
    let mut mapped_files = 0;
    let mut matched_files = 0;
    let mut mismatched_files = Vec::new();
    let mut missing_from_capture = Vec::new();
    for (relative, entry) in coverage_files(coverage, &known) {
        mapped_files += 1;
        if !known.contains(&relative) {
            missing_from_capture.push(relative);
        } else if captured_line_count_for(&relative, context)
            .is_some_and(|lines| !lines_fit_in_file(entry, lines))
        {
            mismatched_files.push(relative);
        } else {
            matched_files += 1;
        }
    }

    if mapped_files == 0 {
        return not_available_content_check(None);
    }
    build_content_check(ContentCheckParams {
        kind: "path-and-line-bounds".to_string(),
        matched_files,
        mapped_files,
        mismatched_files: Some(mismatched_files),
        missing_from_capture: Some(missing_from_capture),
        detail: None,
    })
}

// @topic external-input-connectors
pub fn check_parsed_coverage(
    coverage: CoverageInput,
    context: Option<&CaptureContext>,
) -> ConnectorResult<CoverageInput> {
    let revision = compare_revisions(RevisionComparisonInput {
        expected_revision: context.and_then(|c| c.head_revision.clone()),
        declared_revision: coverage.revision.clone(),
        embedded_revision: extract_embedded_coverage_revision(&coverage),
        expected_side: context.and_then(|c| c.revision_side.clone()),
    });
    let checks = ConnectorChecks {
        revision,
        content: check_coverage_content(&coverage, context),
        presence: "present".to_string(),
        schema: "accepted".to_string(),
        inputs: vec![InputCheckEntry {
            kind: "istanbul-coverage".to_string(),
            path: coverage.source_path.clone().filter(|p| !p.is_empty()),
            suite: None,
            presence: "present".to_string(),
            schema: Some("accepted".to_string()),
            bytes: None,
            detail: None,
        }],
        missing_inputs: Vec::new(),
    };
    build_connector_result("istanbul-coverage", Some(coverage), checks)
}

#[cfg(test)]
mod tests {
    //! Expected values are what `dist/connectors/istanbul-coverage.js` gives for the same inputs.
    use super::*;

    #[test]
    fn counts_written_as_arrays_are_read_by_index() {
        let arrays = file_coverage(&serde_json::json!({"s": [1, 0], "f": [3], "b": [[1, 0]]}));
        let objects = file_coverage(
            &serde_json::json!({"s": {"0": 1, "1": 0}, "f": {"0": 3}, "b": {"0": [1, 0]}}),
        );
        assert_eq!(
            (arrays.s, arrays.f, arrays.b),
            (objects.s, objects.f, objects.b)
        );
    }

    #[test]
    fn counts_typescript_cannot_sum_are_noted() {
        let noted = |entry: Value| file_coverage(&entry).uncountable;
        for b in [
            serde_json::json!([1, 0]),
            serde_json::json!({"0": null}),
            serde_json::json!({"0": "1"}),
            serde_json::json!({"0": {}}),
            serde_json::json!("ab"),
        ] {
            let found = noted(serde_json::json!({"f": [1], "b": b}));
            assert_eq!(found.as_deref(), Some("a branch that is not a list"), "{b}");
        }
        for entry in [
            serde_json::json!({"f": ["3"]}),
            serde_json::json!({"f": [], "s": {"0": "0"}}),
            serde_json::json!({"s": "12"}),
        ] {
            let found = noted(entry.clone());
            assert_eq!(
                found.as_deref(),
                Some("a count that is not a number"),
                "{entry}"
            );
        }
        for entry in [
            serde_json::json!({"f": [null, true], "b": {"0": [1, "0"]}}),
            serde_json::json!({"f": [3], "s": ["1"]}),
            serde_json::json!({"b": null}),
            serde_json::json!({"b": 5}),
            serde_json::json!({"b": ""}),
        ] {
            assert_eq!(noted(entry.clone()), None, "{entry}");
        }
    }
}
