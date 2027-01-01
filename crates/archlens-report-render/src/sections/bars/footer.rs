use super::format::has_named_rows;
use archlens_report_model::model::{BarCompareKind, BarPicture};

struct AttachGap {
    family: String,
    measured: usize,
    unmeasured: usize,
    total: usize,
    reason: Option<String>,
}

fn format_count(n: usize) -> String {
    let s = n.to_string();
    let mut out = String::with_capacity(s.len() + s.len() / 3);
    for (i, ch) in s.chars().enumerate() {
        if i > 0 && (s.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

fn row_nouns(picture: &BarPicture, qualify_changed: bool) -> (&'static str, &'static str) {
    let first = picture.query["steps"].as_array().and_then(|s| s.first());
    match first.map(|s| (s[0].as_str(), s[1]["kind"].as_str())) {
        Some((Some("extensions"), Some("changed-function"))) if qualify_changed => {
            ("changed function", "changed functions")
        }
        Some((Some("extensions"), Some("changed-function"))) => ("function", "functions"),
        Some((Some("repositoryFiles"), _))
        | Some((Some("extensions"), Some("git-history-by-file"))) => ("file", "files"),
        _ if !picture.rows.is_empty() && has_named_rows(picture) => ("function", "functions"),
        _ if !picture.rows.is_empty() => ("file", "files"),
        _ => ("item", "items"),
    }
}

fn attach_gap(picture: &BarPicture, attr: &str) -> Option<AttachGap> {
    let steps = picture.query["steps"].as_array()?;
    let (alias, _) = attr.rsplit_once('.')?;
    let (index, step) = steps
        .iter()
        .enumerate()
        .find(|(_, s)| s[0] == "attach" && s[1]["as"] == alias)?;
    let family = step[1]["kind"].as_str()?;
    let collected = format!("{alias} ({family}) is unknown for ");
    let uncollected = format!(" collects no {family} facts, so {alias} is unknown for ");
    let step_tag = format!(" items at step {}", index + 1);
    for line in &picture.limits {
        let detail = if line.starts_with(&collected) || line.contains(&uncollected) {
            line.as_str()
        } else {
            line.split_once(": ").map_or(line.as_str(), |(_, d)| d)
        };
        let (counts, reason) = if let Some(rest) = detail.strip_prefix(&collected) {
            let (counts, why) = rest.split_once(&format!("{step_tag}: "))?;
            (counts, Some(why.trim_end_matches('.').to_string()))
        } else if let Some((_, rest)) = detail.split_once(&uncollected) {
            (rest.strip_suffix(&format!("{step_tag}."))?, None)
        } else {
            continue;
        };
        let (u, t) = counts.split_once(" of ")?;
        let (unmeasured, total) = (u.parse::<usize>().ok()?, t.parse::<usize>().ok()?);
        if unmeasured > 0 && total >= unmeasured {
            return Some(AttachGap {
                family: family.to_string(),
                measured: total - unmeasured,
                unmeasured,
                total,
                reason,
            });
        }
    }
    None
}

fn plain_reason(family: &str, raw_reason: Option<&str>) -> String {
    let noun = match family {
        "cpu-profile-by-function" => "CPU samples",
        "istanbul-by-function" | "istanbul-by-file" => "coverage data",
        "git-history-by-file" => "Git history",
        _ => "recorded data",
    };
    match raw_reason {
        None => format!("had no {noun} collected"),
        Some(r) if r.ends_with(" without a row") && !r.contains(", ") => format!("had no {noun}"),
        Some(r) if r.ends_with(" with several rows") && !r.contains(", ") => {
            format!("matched more than one {noun} entry")
        }
        Some(r) if r.ends_with(" with a value already set") && !r.contains(", ") => {
            format!("already had {noun} set")
        }
        Some(r) => format!("could not be matched ({r})"),
    }
}

/// Whether `attr` was read from measured line coverage: its attach step or, without one, the rows
/// themselves. A field that only has "line" in its name, such as Git's added lines, is not.
fn from_line_coverage(picture: &BarPicture, attr: &str) -> bool {
    let steps = picture.query["steps"].as_array();
    let attached = attr.rsplit_once('.').and_then(|(alias, _)| {
        steps?
            .iter()
            .find(|s| s[0] == "attach" && s[1]["as"] == alias)
    });
    attached
        .or_else(|| steps?.first().filter(|s| s[0] == "extensions"))
        .and_then(|step| step[1]["kind"].as_str())
        .is_some_and(|kind| kind.starts_with("istanbul-"))
}

fn share_clause(picture: &BarPicture) -> Option<String> {
    let compare = picture.compare.as_ref()?;
    if compare.kind != BarCompareKind::Share {
        return None;
    }
    let by_lines = compare.unit.as_deref().map(str::trim) == Some("lines")
        || compare.value.to_ascii_lowercase().contains("line")
        || compare
            .total
            .as_deref()
            .is_some_and(|t| t.to_ascii_lowercase().contains("line"));
    if by_lines && from_line_coverage(picture, &compare.value) {
        return Some("coverage counts lines of the source that ran at least once".to_string());
    }
    Some(match compare.unit.as_deref().map(str::trim) {
        Some(unit) if !unit.is_empty() => format!("the share counts {unit} out of the total"),
        _ => "the share compares the part against the total".to_string(),
    })
}

pub(super) fn unmeasured_heading_count(picture: &BarPicture) -> usize {
    if let Some(gap) = attach_gap(picture, &picture.value) {
        return gap.unmeasured;
    }
    if let Some(gap) = picture
        .compare
        .as_ref()
        .and_then(|c| attach_gap(picture, &c.value))
    {
        return gap.unmeasured;
    }
    picture
        .gaps
        .iter()
        .map(|(_, count)| *count)
        .max()
        .unwrap_or(0)
}

pub(super) fn not_measured_heading(picture: &BarPicture, count: usize) -> String {
    let (singular, plural) = row_nouns(picture, false);
    format!(
        "Not measured: {} {}",
        format_count(count),
        if count == 1 { singular } else { plural }
    )
}

pub(super) fn footer_note(picture: &BarPicture) -> Option<String> {
    let (_, plural) = row_nouns(picture, true);
    let lead = if let Some(gap) = attach_gap(picture, &picture.value) {
        let verb = if gap.measured == 1 { "was" } else { "were" };
        let why = plain_reason(&gap.family, gap.reason.as_deref());
        Some(format!(
            "{} of {} {plural} {verb} measured; the other {} {why}",
            format_count(gap.measured),
            format_count(gap.total),
            format_count(gap.unmeasured)
        ))
    } else if !picture.not_measured.is_empty() {
        let (measured, unmeasured) = (picture.rows.len(), picture.not_measured.len());
        let verb = if measured == 1 { "was" } else { "were" };
        Some(format!(
            "{} of {} {plural} {verb} measured; the other {} had no recorded value",
            format_count(measured),
            format_count(measured + unmeasured),
            format_count(unmeasured)
        ))
    } else if let Some(gap) = picture
        .compare
        .as_ref()
        .and_then(|c| attach_gap(picture, &c.value))
    {
        let label = if gap.family.starts_with("istanbul-") {
            "had recorded coverage"
        } else {
            "had a compared value"
        };
        let why = plain_reason(&gap.family, gap.reason.as_deref());
        Some(format!(
            "{} of {} {plural} {label}; the other {} {why}",
            format_count(gap.measured),
            format_count(gap.total),
            format_count(gap.unmeasured)
        ))
    } else {
        None
    };
    let share = share_clause(picture);
    match (lead, share) {
        (Some(l), Some(s)) => Some(format!("{l}, and {s}.")),
        (Some(l), None) => Some(format!("{l}.")),
        (None, Some(s)) => {
            let mut chars = s.chars();
            let first = chars.next()?.to_uppercase().collect::<String>();
            Some(format!("{first}{}.", chars.as_str()))
        }
        (None, None) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use archlens_report_model::model::BarCompare;
    use serde_json::json;

    fn sample(
        compare: Option<BarCompare>,
        limits: Vec<&str>,
        gaps: Vec<(&str, usize)>,
    ) -> BarPicture {
        BarPicture {
            title: None,
            lead: None,
            label: None,
            row_label: None,
            query: json!({
                "v": 1,
                "steps": [
                    ["extensions", {"kind": "changed-function"}],
                    ["join", "declaration"],
                    ["attach", {"kind": "cpu-profile-by-function", "as": "cpu"}],
                    ["attach", {"kind": "istanbul-by-function", "as": "cov"}]
                ]
            }),
            value: "cpu.selfUs".into(),
            unit: "ms".into(),
            compare,
            highlight: None,
            rows: vec![],
            not_measured: vec![],
            gaps: gaps.into_iter().map(|(f, n)| (f.into(), n)).collect(),
            limits: limits.into_iter().map(String::from).collect(),
            unmeasured_files: vec![],
        }
    }

    fn line_share() -> BarCompare {
        BarCompare {
            kind: BarCompareKind::Share,
            value: "cov.coveredLines".into(),
            total: Some("cov.executableLines".into()),
            unit: Some("lines".into()),
            label: None,
            part_label: None,
            rest_label: None,
        }
    }

    #[test]
    fn footer_note_and_heading_follow_measured_counts_and_compare_presence() {
        let cpu_lim = "cpu-profile: cpu (cpu-profile-by-function) is unknown for 1246 of 1260 items at step 3: 1246 without a row.";
        let cov_lim = "istanbul-coverage: cov (istanbul-by-function) is unknown for 1162 of 1260 items at step 4: 1162 without a row.";
        let both = sample(
            Some(line_share()),
            vec![cpu_lim, cov_lim],
            vec![
                ("cpu-profile-by-function", 1246),
                ("istanbul-by-function", 1162),
            ],
        );
        assert_eq!(
            footer_note(&both).as_deref(),
            Some(
                "14 of 1,260 changed functions were measured; the other 1,246 had no CPU samples, and coverage counts lines of the source that ran at least once."
            )
        );
        assert_eq!(
            not_measured_heading(&both, unmeasured_heading_count(&both)),
            "Not measured: 1,246 functions"
        );

        let single = sample(None, vec![cpu_lim], vec![("cpu-profile-by-function", 1246)]);
        assert_eq!(
            footer_note(&single).as_deref(),
            Some(
                "14 of 1,260 changed functions were measured; the other 1,246 had no CPU samples."
            )
        );

        let only_cov = "istanbul-coverage: cov (istanbul-by-function) is unknown for 1 of 5 items at step 4: 1 without a row.";
        let compare_only = sample(
            Some(line_share()),
            vec![only_cov],
            vec![("istanbul-by-function", 1)],
        );
        assert_eq!(
            footer_note(&compare_only).as_deref(),
            Some(
                "4 of 5 changed functions had recorded coverage; the other 1 had no coverage data, and coverage counts lines of the source that ran at least once."
            )
        );
        assert_eq!(
            not_measured_heading(&compare_only, unmeasured_heading_count(&compare_only)),
            "Not measured: 1 function"
        );

        let clean_share = sample(Some(line_share()), vec![], vec![]);
        assert_eq!(
            footer_note(&clean_share).as_deref(),
            Some("Coverage counts lines of the source that ran at least once.")
        );
        assert_eq!(footer_note(&sample(None, vec![], vec![])), None);
    }

    #[test]
    fn a_share_of_git_lines_does_not_claim_coverage() {
        let mut churn = line_share();
        churn.value = "history.addedLines".into();
        churn.total = Some("history.churn".into());
        let mut picture = sample(Some(churn), vec![], vec![]);
        picture.query = json!({"v": 1, "steps": [
            ["repositoryFiles", "src/**"],
            ["attach", {"kind": "git-history-by-file", "as": "history"}]
        ]});
        assert_eq!(
            footer_note(&picture).as_deref(),
            Some("The share counts lines out of the total.")
        );
    }
}
