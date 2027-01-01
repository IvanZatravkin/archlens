use super::{contents::check_runtime_content, parse_source_map_text};
use crate::formats::checks::CaptureContext;
use archlens_core::connectors::runtime::{ParsedRuntimeBundle, ParsedSourceMap};
use archlens_core::util::hash;
use indexmap::IndexMap;
use serde_json::Value;

/// Expected locations are what `resolveSourceMapLocation` returns for the same map.
#[test]
fn a_column_takes_the_preceding_mapping_and_unmapped_segments_end_it() {
    let map = parse_source_map_text(
        br#"{"version":3,"sources":["a.ts"],"mappings":"IAAA,IACI,E;;AAAA"}"#,
    )
    .unwrap();
    let at = |line, column| {
        archlens_core::connectors::runtime::resolve_source_map_location(&map, line, column)
            .map(|location| (location.line, location.column))
    };
    assert_eq!(
        [
            at(0, 3),
            at(0, 4),
            at(0, 7),
            at(0, 8),
            at(0, 10),
            at(1, 0),
            at(-1, 0)
        ],
        [
            None,
            Some((1, 0)),
            Some((1, 0)),
            Some((2, 4)),
            None,
            None,
            None
        ]
    );
    assert_eq!(at(2, 99), Some((2, 4)));
}

/// Expected outcomes are what `dist/connectors/runtime.js` returns for `parseRuntimeInputs`.
#[test]
fn check_runtime_content_reports_match_mismatch_missing_hash_and_unavailable() {
    use crate::formats::checks::format_content_status_line;

    let bundle = |sources: &[&str], contents: Option<&[&str]>| {
        vec![ParsedRuntimeBundle {
            bundle_path: "app.js".to_string(),
            source_map_path: Some("app.js.map".to_string()),
            file_name: "app.js".to_string(),
            bundle_text: None,
            source_map: Some(ParsedSourceMap {
                version: 3,
                file: None,
                source_root: None,
                sources: sources.iter().map(|s| (*s).to_string()).collect(),
                sources_content: contents.map(|list| {
                    list.iter()
                        .map(|s| Value::String((*s).to_string()))
                        .collect()
                }),
                lines: vec![Vec::new()],
            }),
        }]
    };

    let mixed = bundle(
        &["src/ok.ts", "src/bad.ts", "src/gone.ts"],
        Some(&[
            "export const ok = 1;\n",
            "export const v = 2;\n",
            "export const g = 3;\n",
        ]),
    );
    let ctx = CaptureContext {
        captured_files: Some(IndexMap::from([
            (
                "src/ok.ts".to_string(),
                "export const ok = 1;\n".to_string(),
            ),
            (
                "src/bad.ts".to_string(),
                "export const v = 9;\n".to_string(),
            ),
        ])),
        ..CaptureContext::default()
    };
    let (check, _) = check_runtime_content(&mixed, None, Some(&ctx));
    assert_eq!(check.status, "mismatch");
    assert_eq!((check.matched_files, check.mapped_files), (1, 3));
    assert_eq!(check.mismatched_files, Some(vec!["src/bad.ts".to_string()]));
    assert_eq!(
        check.missing_from_capture,
        Some(vec!["src/gone.ts".to_string()])
    );
    assert_eq!(
        format_content_status_line(&check),
        "Content check: 1 of 3 mapped files match captured blobs (1 mismatched, 1 missing from capture)."
    );

    let hashed = bundle(&["src/ok.ts"], Some(&["export const ok = 1;\n"]));
    let hash_ctx = CaptureContext {
        captured_hashes: Some(IndexMap::from([(
            "src/ok.ts".to_string(),
            hash("export const ok = 1;\n"),
        )])),
        ..CaptureContext::default()
    };
    let (check, _) = check_runtime_content(&hashed, None, Some(&hash_ctx));
    assert_eq!(check.status, "matched");
    assert_eq!((check.matched_files, check.mapped_files), (1, 1));
    assert_eq!(
        format_content_status_line(&check),
        "Content check: 1 of 1 mapped files match captured blobs."
    );

    let no_content = bundle(&["src/ok.ts"], None);
    let (check, _) = check_runtime_content(&no_content, None, Some(&ctx));
    assert_eq!(check.status, "not-available");
    assert_eq!(
        format_content_status_line(&check),
        "Content check: not available."
    );
}

#[test]
fn before_m7_line_index_discriminators_keep_signed_i64_results() {
    let crlf = super::compute_line_starts("a\r\nb");
    assert_eq!(crlf, vec![0, 3]);
    assert_eq!(super::offset_to_line_col(&crlf, 3), (1, 0));

    let final_newline = super::compute_line_starts("a\n");
    assert_eq!(final_newline, vec![0, 2]);
    assert_eq!(super::offset_to_line_col(&final_newline, 2), (1, 0));

    assert_eq!(super::offset_to_line_col(&[0], -1), (0, -1));
    let above_u32 = i64::from(u32::MAX) + 1;
    assert_eq!(super::offset_to_line_col(&[0], above_u32), (0, above_u32));
}
