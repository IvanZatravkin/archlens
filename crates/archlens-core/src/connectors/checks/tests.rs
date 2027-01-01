//! Expected values are what `dist/connectors/checks.js` gives for the same inputs.
use super::*;

#[test]
fn conflicting_claims_that_both_fit_the_capture_drop_the_expected_revision() {
    let check = compare_revisions(RevisionComparisonInput {
        expected_revision: Some("abcdef".to_string()),
        declared_revision: Some("abc".to_string()),
        embedded_revision: Some("abcd9".to_string()),
        expected_side: None,
    });
    assert_eq!(check.status, "mismatch");
    let check = compare_revisions(RevisionComparisonInput {
        expected_revision: Some("abc".to_string()),
        declared_revision: Some("abc1".to_string()),
        embedded_revision: Some("abc2".to_string()),
        expected_side: None,
    });
    assert_eq!(
        format_revision_status_line(&check),
        "Revision: mismatch (declared revision abc1 conflicts with embedded revision abc2 (capture head is abc))."
    );
}

#[test]
fn line_counts_include_the_line_after_a_final_newline() {
    let context = CaptureContext {
        captured_files: Some(IndexMap::from([("a.ts".to_string(), "x\n".to_string())])),
        ..CaptureContext::default()
    };
    assert_eq!(captured_line_count_for("a.ts", Some(&context)), Some(2));
}

#[test]
fn compare_revisions_reports_matched_mismatch_missing_and_conflicts() {
    let cases = [
        (
            Some("abcdef123456"),
            Some("abcdef"),
            Some("abcdef12"),
            "matched",
            Some("abcdef"),
            Some("abcdef123456"),
            "Revision: matched (abcdef).",
        ),
        (
            Some("abcdef123456"),
            Some("999999"),
            Some("999999"),
            "mismatch",
            Some("999999"),
            Some("abcdef123456"),
            "Revision: mismatch (999999 does not match capture head abcdef123456).",
        ),
        (
            Some("abcdef123456"),
            Some("abcdef"),
            Some("999999"),
            "mismatch",
            Some("999999"),
            Some("abcdef123456"),
            "Revision: mismatch (999999 does not match capture head abcdef123456). embedded revision 999999 conflicts with declared revision abcdef.",
        ),
        (
            None,
            Some("111111"),
            Some("222222"),
            "mismatch",
            Some("222222"),
            None,
            "Revision: mismatch (declared revision 111111 conflicts with embedded revision 222222).",
        ),
        (
            Some("abcdef123456"),
            None,
            None,
            "missing",
            None,
            Some("abcdef123456"),
            "Revision: missing (no revision recorded; capture head is abcdef123456).",
        ),
        (
            Some("abcdef123456"),
            Some("abcdef12"),
            None,
            "matched",
            Some("abcdef12"),
            Some("abcdef123456"),
            "Revision: matched (abcdef12).",
        ),
    ];
    for (exp, dec, emb, status, actual, expected, line) in cases {
        let check = compare_revisions(RevisionComparisonInput {
            expected_revision: exp.map(str::to_string),
            declared_revision: dec.map(str::to_string),
            embedded_revision: emb.map(str::to_string),
            expected_side: None,
        });
        assert_eq!(check.status, status);
        assert_eq!(check.actual_revision.as_deref(), actual);
        assert_eq!(check.expected_revision.as_deref(), expected);
        assert_eq!(format_revision_status_line(&check), line);
    }
}
