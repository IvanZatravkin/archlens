use archlens_core::js::utf16_len;
use archlens_core::validate::safe_integer;
use indexmap::IndexSet;
use serde_json::{Map, Value};

use crate::formats::checks::normalize_slash;

// @topic external-input-connectors
#[derive(Clone, Debug, Default)]
pub struct TestResultsRawInput {
    pub raw: Vec<u8>,
    pub source_path: Option<String>,
    pub suite: Option<String>,
    pub revision: Option<String>,
    pub root_dir: Option<String>,
    /// Test file path to the source files it exercised.
    pub per_test_files: Option<Map<String, Value>>,
    /// Test file path to its Istanbul coverage map.
    pub per_test_istanbul: Option<Map<String, Value>>,
    /// Test file path to its V8 script coverage entries.
    pub per_test_v8: Option<Map<String, Value>>,
}

pub(super) struct Captured {
    pub(super) known: IndexSet<String>,
    /// Longest first, so the most specific suffix wins.
    by_length: Vec<String>,
}

impl Captured {
    pub(super) fn new(known: IndexSet<String>) -> Self {
        let mut by_length: Vec<String> = known.iter().cloned().collect();
        by_length.sort_by_key(|path| std::cmp::Reverse(utf16_len(path)));
        Self { known, by_length }
    }
}

/// `value && typeof value === 'object'`.
pub(super) fn is_object(value: &Value) -> bool {
    value.is_object() || value.is_array()
}

pub(super) fn list<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value
        .get(key)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

pub(super) fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

pub(super) fn filled<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    text(value, key).filter(|s| !s.is_empty())
}

pub(super) fn duration(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|d| d.is_finite() && *d >= 0.0)
}

/// A line beyond `u32` saturates, and stays beyond the end of any captured file.
pub(super) fn line_number(value: Option<&Value>) -> Option<u32> {
    safe_integer(value).filter(|&n| n >= 1.0).map(|n| n as u32)
}

pub(super) fn resolve_repo_path(
    raw_path: &str,
    root_dir: Option<&str>,
    captured: &Captured,
) -> String {
    let clean = normalize_slash(raw_path);
    let clean = clean.strip_prefix("file://").unwrap_or(&clean);
    if let Some(root) = root_dir.filter(|r| !r.is_empty()) {
        let prefix = format!("{}/", normalize_slash(root).trim_end_matches('/'));
        if let Some(rest) = clean.strip_prefix(&prefix) {
            return rest.to_string();
        }
    }
    let stripped = clean.strip_prefix("./").unwrap_or(clean);
    if captured.known.contains(stripped) {
        return stripped.to_string();
    }
    let suffix = captured.by_length.iter().find(|path| {
        clean
            .strip_suffix(path.as_str())
            .is_some_and(|head| head.ends_with('/'))
    });
    suffix.map_or_else(|| stripped.to_string(), String::clone)
}
