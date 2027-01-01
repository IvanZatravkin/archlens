use std::collections::HashMap;

use indexmap::{IndexMap, IndexSet};

use crate::runtime::line_index::{index_for_offset, line_starts};
use archlens_core::connectors::runtime::ParsedRuntimeBundle;
use archlens_core::js::{path_normalize, utf16_len};
use archlens_core::runtime::model::{RuntimeBundleSpec, SourceMapLookup, V8Coverage};

fn strip_prefix_ignore_case<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let head = s.get(..prefix.len())?;
    head.eq_ignore_ascii_case(prefix)
        .then(|| &s[prefix.len()..])
}

fn normalize_posix(raw: &str) -> String {
    let mut cleaned = raw.replace('\\', "/");
    if let Some(rest) = strip_prefix_ignore_case(&cleaned, "file:///") {
        cleaned = format!("/{rest}");
    }
    if let Some(rest) = strip_prefix_ignore_case(&cleaned, "file://") {
        cleaned = rest.to_string();
    }
    let normalized = path_normalize(&cleaned);
    if normalized == "/" {
        return normalized;
    }
    let trimmed = normalized.trim_end_matches('/');
    if trimmed == "." {
        return String::new();
    }
    trimmed.to_string()
}

fn strip_leading_dots(mut p: &str) -> &str {
    while let Some(rest) = p.strip_prefix("../").or_else(|| p.strip_prefix("./")) {
        p = rest;
    }
    p.trim_start_matches('/')
}

pub(super) fn is_builtin_url(url: &str) -> bool {
    url.is_empty()
        || url.starts_with("node:")
        || url.starts_with("v8/")
        || url.starts_with("native ")
}

pub(super) fn strip_url_query_and_hash(url: &str) -> String {
    url.split(['?', '#'])
        .next()
        .unwrap_or("")
        .replace('\\', "/")
}

// @topic source-map-runtime
/// A bundle a profile or coverage script URL can be matched to.
pub trait BundleUrl {
    fn url(&self) -> &str;
}

impl BundleUrl for RuntimeBundleSpec {
    fn url(&self) -> &str {
        &self.url
    }
}

impl BundleUrl for ParsedRuntimeBundle {
    fn url(&self) -> &str {
        &self.bundle_path
    }
}

fn output_suffix(path: &str) -> Option<&str> {
    let path = path.strip_prefix("./").unwrap_or(path);
    for marker in ["/dist/", "/build/", "/bundle/", "/out/"] {
        if let Some(at) = path.rfind(marker) {
            return Some(&path[at + marker.len()..]);
        }
        if let Some(rest) = path.strip_prefix(&marker[1..]) {
            return Some(rest);
        }
    }
    None
}

fn script_suffix_matches(clean: &str, suffix: &str) -> bool {
    let suffix = suffix.strip_prefix("bundle/").unwrap_or(suffix);
    if suffix.is_empty() {
        return false;
    }
    let bundle_output = output_suffix(suffix).unwrap_or(suffix);
    if let Some(output) = output_suffix(clean) {
        return output == bundle_output;
    }
    if suffix.contains('/') {
        clean == suffix
            || clean.ends_with(&format!("/{suffix}"))
            || suffix.ends_with(&format!("/{clean}"))
    } else {
        clean == suffix || clean.ends_with(&format!("/{suffix}"))
    }
}

// @topic source-map-runtime
pub fn match_script_url<'a, T: BundleUrl>(url: &str, bundles: &'a [T]) -> Option<&'a T> {
    let clean = strip_url_query_and_hash(url);
    if clean.is_empty() || is_builtin_url(&clean) {
        return None;
    }

    // Exact and directory-suffix matches both require the same final path component.
    let name = clean.rsplit('/').next();
    let mut best_suffix = None;
    let mut best_len = 0;
    for b in bundles {
        let path = b.url().split(['?', '#']).next().unwrap_or_default();
        if path.rsplit(['/', '\\']).next() != name {
            continue;
        }
        let full = path.replace('\\', "/");
        if full == clean {
            return Some(b);
        }
        let norm = full.strip_prefix("./").unwrap_or(&full);
        if script_suffix_matches(&clean, norm) && utf16_len(norm) > best_len {
            best_len = utf16_len(norm);
            best_suffix = Some(b);
        }
    }
    best_suffix
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SourceResolution {
    Captured { file: String },
    Ambiguous { raw_source: String },
    External,
}

// @topic source-map-runtime
/// Resolves a source-map originalSource path against captured_files, stripping source_root
/// when present, filtering third-party/bundler paths and dropping ambiguous suffix matches.
pub fn resolve_original_source(
    raw_source: &str,
    captured_files: &IndexSet<String>,
    source_root: Option<&str>,
) -> SourceResolution {
    if raw_source.is_empty() {
        return SourceResolution::External;
    }
    let norm = normalize_posix(raw_source);
    if norm.is_empty()
        || norm.starts_with("node:")
        || norm.starts_with("webpack/")
        || norm.contains("/webpack/runtime/")
        || norm.starts_with("node_modules/")
        || norm.contains("/node_modules/")
    {
        return SourceResolution::External;
    }

    let mut candidate = norm.as_str();
    let mut rooted_absolute = false;
    if let Some(root) = source_root.filter(|r| !r.is_empty()) {
        let normalized = normalize_posix(root);
        let root = normalized.trim_end_matches('/');
        if !root.is_empty() {
            if root.starts_with('/') {
                if candidate.starts_with('/') {
                    let Some(rest) = candidate
                        .strip_prefix(root)
                        .and_then(|rest| rest.strip_prefix('/'))
                    else {
                        return SourceResolution::External;
                    };
                    candidate = rest;
                    rooted_absolute = true;
                }
            } else if let Some(rest) = candidate
                .strip_prefix(root)
                .and_then(|rest| rest.strip_prefix('/'))
            {
                candidate = rest;
            } else {
                let marker = format!("/{}/", root.trim_start_matches('/'));
                if let Some(at) = candidate.find(&marker) {
                    candidate = &candidate[at + marker.len()..];
                }
            }
        }
    }

    let captured = |file: &str| SourceResolution::Captured {
        file: file.to_string(),
    };
    let ambiguous = || SourceResolution::Ambiguous {
        raw_source: raw_source.to_string(),
    };
    let stripped = strip_leading_dots(candidate);
    if captured_files.contains(stripped) {
        return captured(stripped);
    }
    if rooted_absolute {
        return SourceResolution::External;
    }

    // A build path may put an arbitrary prefix before a captured repo-relative path (for example
    // .worktrees/<name>/src/...).
    let mut best: Option<&str> = None;
    let mut best_len = 0;
    let mut tied = false;
    for file in captured_files {
        let suffix = format!("/{file}");
        if !candidate.ends_with(&suffix) && !stripped.ends_with(&suffix) {
            continue;
        }
        let len = utf16_len(file);
        if len > best_len {
            best_len = len;
            best = Some(file);
            tied = false;
        } else if len == best_len && best != Some(file.as_str()) {
            tied = true;
        }
    }
    if tied {
        return ambiguous();
    }
    if let Some(file) = best {
        return captured(file);
    }

    // A relative source path may be a suffix of several captured paths (utils/index.ts in two packages).
    let suffix = format!("/{stripped}");
    let mut matches = captured_files
        .iter()
        .filter(|f| *f == stripped || f.ends_with(&suffix));
    match (matches.next(), matches.next()) {
        (Some(only), None) => captured(only),
        (Some(_), Some(_)) => ambiguous(),
        _ => SourceResolution::External,
    }
}

#[cfg(test)]
mod identity_tests;

/// Offsets count UTF-16 code units, as V8 coverage ranges do.
fn build_line_starts(text: &str) -> Vec<u64> {
    line_starts(text)
        .into_iter()
        .map(|start| start as u64)
        .collect()
}

fn offset_to_line_col(line_starts: &[u64], offset: u64) -> (u32, u32) {
    let line = index_for_offset(line_starts, offset);
    let col = offset.saturating_sub(line_starts[line]);
    (saturate(line as u64), saturate(col))
}

fn saturate(v: u64) -> u32 {
    u32::try_from(v).unwrap_or(u32::MAX)
}

pub(super) enum FrameInfo {
    Captured { file: String, line: Option<u32> },
    External,
    Unmapped,
}

pub(super) struct Resolver<'a> {
    bundles: &'a [RuntimeBundleSpec],
    lookup: &'a SourceMapLookup<'a>,
    captured_files: &'a IndexSet<String>,
    source_root: Option<&'a str>,
    pub(super) ambiguous: IndexSet<String>,
    pub(super) unmapped_urls: IndexSet<String>,
}

impl<'a> Resolver<'a> {
    pub(super) fn new(
        bundles: &'a [RuntimeBundleSpec],
        lookup: &'a SourceMapLookup<'a>,
        captured_files: &'a IndexSet<String>,
        source_root: Option<&'a str>,
    ) -> Self {
        Self {
            bundles,
            lookup,
            captured_files,
            source_root,
            ambiguous: IndexSet::new(),
            unmapped_urls: IndexSet::new(),
        }
    }

    /// The captured file a mapped source names; an ambiguous one is remembered for the status.
    fn captured(&mut self, original_source: &str) -> Option<String> {
        match resolve_original_source(original_source, self.captured_files, self.source_root) {
            SourceResolution::Captured { file } => Some(file),
            SourceResolution::Ambiguous { raw_source } => {
                self.ambiguous.insert(raw_source);
                None
            }
            SourceResolution::External => None,
        }
    }

    pub(super) fn frame(&mut self, url: &str, line0: i64, col0: i64) -> FrameInfo {
        if is_builtin_url(url) || line0 < 0 || col0 < 0 {
            return FrameInfo::External;
        }
        let Some(bundle) = match_script_url(url, self.bundles) else {
            self.unmapped_urls.insert(strip_url_query_and_hash(url));
            return FrameInfo::Unmapped;
        };
        if !bundle.has_source_map {
            return FrameInfo::Unmapped;
        }
        let mapped = (self.lookup)(url, saturate(line0 as u64), saturate(col0 as u64));
        let Some(mapped) = mapped.filter(|m| !m.original_source.is_empty()) else {
            return FrameInfo::External;
        };
        match self.captured(&mapped.original_source) {
            Some(file) => FrameInfo::Captured {
                file,
                line: mapped.original_line.map(|l| l.saturating_add(1)),
            },
            None => FrameInfo::External,
        }
    }
}

pub(super) fn coverage_calls(
    coverage: Option<&V8Coverage>,
    resolver: &mut Resolver<'_>,
) -> Result<IndexMap<String, f64>, String> {
    let mut calls_by_file: IndexMap<String, f64> = IndexMap::new();
    if let Some(coverage) = coverage {
        let mut line_starts_cache: HashMap<&str, Vec<u64>> = HashMap::new();
        for script in &coverage.result {
            if is_builtin_url(&script.url) {
                continue;
            }
            let Some(bundle) = match_script_url(&script.url, resolver.bundles) else {
                resolver
                    .unmapped_urls
                    .insert(strip_url_query_and_hash(&script.url));
                continue;
            };
            let Some(text) = bundle.text.as_deref().filter(|_| bundle.has_source_map) else {
                continue;
            };
            let starts = line_starts_cache
                .entry(&bundle.url)
                .or_insert_with(|| build_line_starts(text));
            for function in &script.functions {
                let Some(ranges) = &function.ranges else {
                    return Err("Cannot read properties of undefined (reading '0')".to_string());
                };
                let Some(range) = ranges.first().filter(|r| r.count > 0.0) else {
                    continue;
                };
                let (line0, col0) = offset_to_line_col(starts, range.start_offset);
                let mapped = (resolver.lookup)(&script.url, line0, col0);
                let Some(mapped) = mapped.filter(|m| !m.original_source.is_empty()) else {
                    continue;
                };
                if let Some(file) = resolver.captured(&mapped.original_source) {
                    *calls_by_file.entry(file).or_insert(0.0) += range.count;
                }
            }
        }
    }
    Ok(calls_by_file)
}

#[cfg(test)]
mod tests {
    //! Expected values are what dist of src/runtime/facts.ts returns for the same inputs.
    use super::*;

    #[test]
    fn mapped_sources_resolve_to_one_captured_file_or_none() {
        let files: IndexSet<String> = ["a/utils/i.ts", "b/utils/i.ts", "src/m.ts"]
            .map(String::from)
            .into();
        let resolve = |source| resolve_original_source(source, &files, None);
        let main = SourceResolution::Captured {
            file: "src/m.ts".to_string(),
        };
        assert_eq!(
            resolve("utils/i.ts"),
            SourceResolution::Ambiguous {
                raw_source: "utils/i.ts".to_string()
            }
        );
        assert_eq!(resolve("file:///w/t/src/m.ts"), main);
        assert_eq!(resolve("../../src/m.ts"), main);
        assert_eq!(resolve("x/node_modules/y.js"), SourceResolution::External);
    }

    #[test]
    fn before_m7_line_index_discriminators_keep_unsigned_results() {
        let crlf = build_line_starts("a\r\nb");
        assert_eq!(crlf, vec![0, 3]);
        assert_eq!(offset_to_line_col(&crlf, 3), (1, 0));

        let final_newline = build_line_starts("a\n");
        assert_eq!(final_newline, vec![0, 2]);
        assert_eq!(offset_to_line_col(&final_newline, 2), (1, 0));

        let above_u32 = u64::from(u32::MAX) + 1;
        assert_eq!(
            offset_to_line_col(&build_line_starts("x"), above_u32),
            (0, u32::MAX)
        );
    }

    #[test]
    fn current_directory_source_spellings_keep_historical_resolution() {
        let dot_files: IndexSet<String> = ["."].map(String::from).into();
        for source in ["./", "a/../", "file://./"] {
            assert_eq!(normalize_posix(source), "");
            assert_eq!(
                resolve_original_source(source, &dot_files, None),
                SourceResolution::External
            );
        }

        assert_eq!(normalize_posix("/"), "/");
        assert_eq!(normalize_posix("../../src/m.ts"), "../../src/m.ts");

        let files: IndexSet<String> = ["src/m.ts"].map(String::from).into();
        let main = SourceResolution::Captured {
            file: "src/m.ts".to_string(),
        };
        assert_eq!(resolve_original_source("src/m.ts", &files, None), main);
        for root in ["./", "a/../", "file://./"] {
            assert_eq!(
                resolve_original_source("src/m.ts", &files, Some(root)),
                main
            );
        }
    }
}
