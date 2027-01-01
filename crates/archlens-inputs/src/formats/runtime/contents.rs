use indexmap::{IndexMap, IndexSet};
use serde_json::Value;

use crate::formats::checks::{
    CaptureContext, ContentCheckParams, build_content_check, captured_path_set,
    not_available_content_check,
};
use crate::formats::model::ContentCheck;
use archlens_core::connectors::runtime::ParsedRuntimeBundle;
use archlens_core::js::utf16_len;
use archlens_core::util::{hash, slash};

fn is_non_project_source(norm_source: &str) -> bool {
    norm_source.is_empty()
        || norm_source.contains("/node_modules/")
        || [
            "node_modules/",
            "webpack/",
            "rspack/",
            "node:",
            "data:",
            "blob:",
        ]
        .iter()
        .any(|prefix| norm_source.starts_with(prefix))
        || norm_source == "<anonymous>"
}

/// `s.replace(/^(?:\\.\\.?\\/)+/, '')`.
fn strip_leading_dots(mut s: &str) -> &str {
    while let Some(rest) = s.strip_prefix("./").or_else(|| s.strip_prefix("../")) {
        s = rest;
    }
    s
}

fn map_source_to_captured_path(
    raw_source: &str,
    source_root: Option<&str>,
    known_paths: &IndexSet<String>,
    sorted_known: &[&String],
) -> Option<String> {
    let slashed = slash(raw_source);
    let norm = slashed.strip_prefix("file://").unwrap_or(&slashed);
    if is_non_project_source(norm) {
        return None;
    }

    if let Some(source_root) = source_root {
        let slashed_root = slash(source_root);
        let clean_root = strip_leading_dots(&slashed_root).trim_matches('/');
        if !clean_root.is_empty() {
            let marker = format!("/{clean_root}/");
            if let Some(i) = norm.find(&marker) {
                return Some(norm[i + marker.len()..].to_string());
            }
            if let Some(rest) = norm.strip_prefix(&marker[1..]) {
                return Some(rest.to_string());
            }
        }
    }

    let stripped = strip_leading_dots(norm);
    if known_paths.contains(stripped) {
        return Some(stripped.to_string());
    }
    sorted_known
        .iter()
        .find(|p| norm == p.as_str() || norm.ends_with(&format!("/{p}")))
        .map(|p| p.to_string())
}

pub(super) fn check_runtime_content(
    bundles: &[ParsedRuntimeBundle],
    source_root: Option<&str>,
    context: Option<&CaptureContext>,
) -> (ContentCheck, IndexMap<String, String>) {
    let known = captured_path_set(context);
    let mut sorted_known: Vec<&String> = known.iter().collect();
    sorted_known.sort_by_key(|p| std::cmp::Reverse(utf16_len(p)));
    let mut source_path_map = IndexMap::new();

    let captured_files = context.and_then(|c| c.captured_files.as_ref());
    let captured_hashes = context.and_then(|c| c.captured_hashes.as_ref());
    let has_capture_evidence = captured_files.is_some_and(|files| !files.is_empty())
        || captured_hashes.is_some_and(|hashes| !hashes.is_empty());
    let has_source_root = source_root.is_some_and(|root| !root.is_empty());

    let mut seen: IndexMap<String, Option<&Value>> = IndexMap::new();
    let mut has_embedded_content = false;

    for map in bundles
        .iter()
        .filter_map(|bundle| bundle.source_map.as_ref())
    {
        for (i, raw_source) in map.sources.iter().enumerate() {
            let norm = slash(raw_source);
            if is_non_project_source(&norm) {
                continue;
            }
            let mapped = map_source_to_captured_path(
                raw_source,
                source_root.or(map.source_root.as_deref()),
                &known,
                &sorted_known,
            );
            let is_mapped = mapped.as_deref().is_some_and(|path| !path.is_empty());
            if let Some(path) = mapped.as_ref().filter(|_| is_mapped) {
                source_path_map.insert(raw_source.clone(), path.clone());
            }
            let embedded = map
                .sources_content
                .as_ref()
                .and_then(|content| content.get(i));
            let is_text = embedded.is_some_and(Value::is_string);
            has_embedded_content |= is_text;

            if !is_mapped && !has_source_root && !has_capture_evidence {
                continue;
            }
            if is_mapped || has_source_root || (has_capture_evidence && is_text) {
                let key = mapped.unwrap_or_else(|| strip_leading_dots(&norm).to_string());
                let entry = seen.entry(key).or_insert(embedded);
                if entry.is_none() && is_text {
                    *entry = embedded;
                }
            }
        }
    }

    if !has_capture_evidence || !has_embedded_content || seen.is_empty() {
        return (not_available_content_check(None), source_path_map);
    }

    let mut matched_files = 0;
    let mut mapped_files = 0;
    let mut mismatched_files = Vec::new();
    let mut missing_from_capture = Vec::new();

    for (repo_path, embedded) in seen {
        let Some(embedded) = embedded.and_then(Value::as_str) else {
            continue;
        };
        mapped_files += 1;
        let captured_text = captured_files.and_then(|files| files.get(&repo_path));
        let captured_hash = captured_hashes.and_then(|hashes| hashes.get(&repo_path));
        let ok = match (captured_text, captured_hash) {
            (Some(text), _) => text.as_str() == embedded,
            (None, Some(captured)) => hash(embedded).eq_ignore_ascii_case(captured),
            (None, None) => {
                missing_from_capture.push(repo_path);
                continue;
            }
        };
        if ok {
            matched_files += 1;
        } else {
            mismatched_files.push(repo_path);
        }
    }

    if mapped_files == 0 {
        return (not_available_content_check(None), source_path_map);
    }

    let content = build_content_check(ContentCheckParams {
        kind: "embedded-source".to_string(),
        matched_files,
        mapped_files,
        mismatched_files: Some(mismatched_files),
        missing_from_capture: Some(missing_from_capture),
        detail: None,
    });
    (content, source_path_map)
}
