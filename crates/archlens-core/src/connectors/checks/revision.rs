use crate::connectors::model::RevisionCheck;
use crate::js::{js_trim, to_lower_case};

// @topic external-input-connectors
pub fn revisions_agree(a: &str, b: &str) -> bool {
    let la = to_lower_case(js_trim(a));
    let lb = to_lower_case(js_trim(b));
    if la.is_empty() || lb.is_empty() {
        return false;
    }
    la.starts_with(&lb) || lb.starts_with(&la)
}

fn trimmed(value: Option<&str>) -> Option<String> {
    value
        .map(js_trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

fn base_side(expected_side: Option<&str>) -> Option<String> {
    expected_side
        .filter(|&side| side == "base")
        .map(str::to_string)
}

fn revision(
    status: &str,
    expected: Option<String>,
    actual: Option<String>,
    side: Option<String>,
    detail: Option<String>,
) -> RevisionCheck {
    RevisionCheck {
        status: status.to_string(),
        expected_revision: expected,
        actual_revision: actual,
        expected_side: side,
        detail,
    }
}

// @topic external-input-connectors
pub fn check_revision(
    expected_revision: Option<&str>,
    actual_revision: Option<&str>,
    expected_side: Option<&str>,
) -> RevisionCheck {
    let expected = trimmed(expected_revision);
    let side = base_side(expected_side);
    let Some(actual) = trimmed(actual_revision) else {
        return revision("missing", expected, None, side, None);
    };
    let Some(expected) = expected else {
        return revision("unchecked", None, Some(actual), side, None);
    };
    let status = if revisions_agree(&expected, &actual) {
        "matched"
    } else {
        "mismatch"
    };
    revision(status, Some(expected), Some(actual), side, None)
}

// @topic external-input-connectors
#[derive(Clone, Debug, Default)]
pub struct RevisionComparisonInput {
    pub expected_revision: Option<String>,
    pub declared_revision: Option<String>,
    pub embedded_revision: Option<String>,
    pub expected_side: Option<String>,
}

// @topic external-input-connectors
/// Compares both a manifest-declared revision and an embedded payload revision against the capture
/// revision. Any disagreement between the claims or with the capture is a mismatch.
pub fn compare_revisions(input: RevisionComparisonInput) -> RevisionCheck {
    let expected = trimmed(input.expected_revision.as_deref());
    let declared = trimmed(input.declared_revision.as_deref());
    let embedded = trimmed(input.embedded_revision.as_deref());
    let expected_side = input.expected_side.as_deref();
    let side = base_side(expected_side);

    let (declared, embedded) = match (declared, embedded) {
        (Some(declared), Some(embedded)) => (declared, embedded),
        (declared, embedded) => {
            return check_revision(
                expected.as_deref(),
                declared.or(embedded).as_deref(),
                expected_side,
            );
        }
    };

    let claims_agree = revisions_agree(&declared, &embedded);
    let conflict =
        format!("declared revision {declared} conflicts with embedded revision {embedded}");
    let Some(expected) = expected else {
        return if claims_agree {
            revision("unchecked", None, Some(declared), side, None)
        } else {
            revision("mismatch", None, Some(embedded), side, Some(conflict))
        };
    };

    let declared_matches = revisions_agree(&expected, &declared);
    let embedded_matches = revisions_agree(&expected, &embedded);
    if declared_matches && embedded_matches {
        if claims_agree {
            return revision("matched", Some(expected), Some(declared), side, None);
        }
        // No expected revision: a mismatch whose expected and actual agree is refused on reading.
        let capture = expected_side.unwrap_or("head");
        let detail = format!("{conflict} (capture {capture} is {expected})");
        return revision("mismatch", None, Some(declared), side, Some(detail));
    }
    let (actual, detail) = if declared_matches {
        let detail =
            format!("embedded revision {embedded} conflicts with declared revision {declared}");
        (embedded, Some(detail))
    } else if embedded_matches {
        (declared, Some(conflict))
    } else if !claims_agree {
        let detail = format!(
            "declared revision {declared} also conflicts with embedded revision {embedded}"
        );
        (declared, Some(detail))
    } else {
        (declared, None)
    };
    revision("mismatch", Some(expected), Some(actual), side, detail)
}

fn actual_text(revision: &RevisionCheck) -> &str {
    revision.actual_revision.as_deref().unwrap_or("undefined")
}

// @topic external-input-connectors
pub fn enforce_revision_match(
    connector_id: &str,
    revision: &RevisionCheck,
    allow_revision_mismatch: bool,
) -> Result<(), String> {
    if revision.status != "mismatch" || allow_revision_mismatch {
        return Ok(());
    }
    let side = revision.expected_side.as_deref().unwrap_or("head");
    let detail = revision
        .detail
        .as_deref()
        .filter(|detail| !detail.is_empty());
    if revision
        .expected_revision
        .as_deref()
        .filter(|value| !value.is_empty())
        .is_none()
        && let Some(detail) = detail
    {
        return Err(format!(
            "{connector_id}: revision mismatch ({detail}). Pass --allow-revision-mismatch to proceed."
        ));
    }
    let suffix = detail.map_or_else(String::new, |d| format!(" {d}."));
    Err(format!(
        "{connector_id}: revision mismatch ({} does not match capture {side} revision {}).{suffix} Pass --allow-revision-mismatch to proceed.",
        actual_text(revision),
        revision.expected_revision.as_deref().unwrap_or("unknown"),
    ))
}

// @topic external-input-connectors
pub fn format_revision_status_line(revision: &RevisionCheck) -> String {
    let side = revision.expected_side.as_deref().unwrap_or("head");
    let expected = revision.expected_revision.as_deref().unwrap_or("unknown");
    match revision.status.as_str() {
        "matched" => format!("Revision: matched ({}).", actual_text(revision)),
        "mismatch" => {
            let detail = revision
                .detail
                .as_deref()
                .filter(|detail| !detail.is_empty());
            if revision
                .expected_revision
                .as_deref()
                .filter(|value| !value.is_empty())
                .is_none()
                && let Some(detail) = detail
            {
                return format!("Revision: mismatch ({detail}).");
            }
            let suffix = detail.map_or_else(String::new, |d| format!(" {d}."));
            format!(
                "Revision: mismatch ({} does not match capture {side} {expected}).{suffix}",
                actual_text(revision)
            )
        }
        "unchecked" => format!(
            "Revision: unchecked ({} could not be checked against capture {side}).",
            revision.actual_revision.as_deref().unwrap_or("input")
        ),
        _ => format!("Revision: missing (no revision recorded; capture {side} is {expected})."),
    }
}
