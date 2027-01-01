//! Parsed runtime inputs shared with runtime analysis.

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::connectors::model::{RevisionCheck, RuntimeManifest};

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecodedSourceMapSegment {
    pub generated_column: i64,
    pub source_index: i64,
    pub original_line: i64,
    pub original_column: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name_index: Option<i64>,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedSourceMap {
    pub version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_root: Option<String>,
    pub sources: Vec<String>,
    /// Entries are only checked for being strings when they are read.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sources_content: Option<Vec<Value>>,
    pub lines: Vec<Vec<DecodedSourceMapSegment>>,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SourceMapLocation {
    pub source: String,
    /// 1-based.
    pub line: i64,
    /// 0-based.
    pub column: i64,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedRuntimeBundle {
    pub bundle_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_map_path: Option<String>,
    pub file_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_map: Option<ParsedSourceMap>,
}

// @topic source-map-runtime
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeInputFacts {
    pub schema_version: u32,
    pub manifest: RuntimeManifest,
    /// The profile as parsed, fields the code never reads included.
    pub cpu_profile: Value,
    pub v8_coverage: Option<Vec<Value>>,
    /// Effective revision check for V8 coverage, independent of the profile revision.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage_revision: Option<RevisionCheck>,
    pub bundles: Vec<ParsedRuntimeBundle>,
    /// Raw source-map `sources` strings to repo-relative paths where resolved.
    pub source_path_map: IndexMap<String, String>,
}

// @topic source-map-runtime
pub fn resolve_source_map_location(
    map: &ParsedSourceMap,
    line_zero_based: i64,
    col_zero_based: i64,
) -> Option<SourceMapLocation> {
    let segments = map.lines.get(usize::try_from(line_zero_based).ok()?)?;
    if segments.first()?.generated_column > col_zero_based {
        return None;
    }
    let (mut lo, mut hi) = (0, segments.len() - 1);
    while lo < hi {
        let mid = (lo + hi + 1) >> 1;
        if segments[mid].generated_column <= col_zero_based {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    let segment = &segments[lo];
    let source = map
        .sources
        .get(usize::try_from(segment.source_index).ok()?)?;
    if source.is_empty() {
        return None;
    }
    Some(SourceMapLocation {
        source: source.clone(),
        line: segment.original_line + 1,
        column: segment.original_column,
    })
}
