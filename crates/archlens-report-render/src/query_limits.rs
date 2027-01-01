use std::borrow::Cow;

use archlens_report_model::model::BarPicture;
use indexmap::IndexMap;

const MAX_EXAMPLES: usize = 3;

#[derive(Clone, Copy, Debug)]
pub struct LimitEntry<'a> {
    pub provider: &'a str,
    pub detail: &'a str,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GroupedLimit<'a> {
    Single {
        provider: &'a str,
        detail: &'a str,
    },
    Group {
        provider: &'a str,
        reason: String,
        count: usize,
        examples: Vec<&'a str>,
    },
}

fn limit_reason(detail: &str) -> Cow<'_, str> {
    if detail.starts_with("Deletion after line ")
        && detail.ends_with(" has no unique enclosing function.")
    {
        return Cow::Borrowed("Deletion has no unique enclosing function");
    }
    if detail.starts_with("No code analysis for ") {
        return Cow::Borrowed("No code analysis");
    }
    if detail.starts_with("Cannot verify whether ") && detail.ends_with(" is callable.") {
        return Cow::Borrowed("Cannot verify whether member is callable");
    }
    if detail.starts_with("No reliable head span for ") {
        return Cow::Borrowed("No reliable head span");
    }
    if detail.starts_with("Head text for ") && detail.ends_with(" was not captured.") {
        return Cow::Borrowed("Head text was not captured");
    }
    if detail.starts_with("No precise line diff for ") {
        return Cow::Borrowed("No precise line diff");
    }
    if detail.starts_with("Diff positions do not match the captured head of ") {
        return Cow::Borrowed("Diff positions do not match captured head");
    }
    if detail.starts_with("Unlinked CPU samples for ") {
        return Cow::Borrowed("Unlinked CPU samples");
    }
    if detail.starts_with("Missing or ambiguous Istanbul count for ") {
        return Cow::Borrowed("Missing or ambiguous Istanbul count");
    }
    if detail.starts_with("Istanbul positions for ")
        && detail.ends_with(" refer to generated code.")
    {
        return Cow::Borrowed("Istanbul positions refer to generated code");
    }
    if detail.starts_with("Istanbul paths or lines do not match ") {
        return Cow::Borrowed("Istanbul paths or lines do not match");
    }
    if detail.starts_with("Incomplete Istanbul function locations in ") {
        return Cow::Borrowed("Incomplete Istanbul function locations");
    }
    if detail.starts_with("Missing or unusable source map for ") {
        return Cow::Borrowed("Missing or unusable source map");
    }
    if detail.starts_with("Source map for ") && detail.ends_with(" does not match captured head.") {
        return Cow::Borrowed("Source map does not match captured head");
    }
    if detail.starts_with("V8 coverage script ")
        && detail.ends_with(" has no matching bundle or source map.")
    {
        return Cow::Borrowed("V8 coverage script has no matching bundle or source map");
    }
    if detail.starts_with("Ambiguous bundle match for V8 coverage script ") {
        return Cow::Borrowed("Ambiguous bundle match for V8 coverage script");
    }
    if detail.starts_with("Missing bundle text for ") {
        return Cow::Borrowed("Missing bundle text");
    }
    if detail.starts_with("V8 coverage offset out of range for ") {
        return Cow::Borrowed("V8 coverage offset out of range");
    }
    if detail.starts_with("Missing or ambiguous V8 coverage count for ") {
        return Cow::Borrowed("Missing or ambiguous V8 coverage count");
    }
    if detail.starts_with("Ambiguous source map path ") {
        return Cow::Borrowed("Ambiguous source map path");
    }
    if detail.starts_with("Join key ") {
        if let Some((_, kind)) = detail.rsplit_once(" has no matching ")
            && let Some(kind) = kind.strip_suffix('.')
        {
            return Cow::Owned(format!("Join key has no matching {kind}"));
        }
        if detail.contains(" is ambiguous ") {
            return Cow::Borrowed("Join key is ambiguous");
        }
    }
    if detail.starts_with("Evidence row ") && detail.ends_with(" has no valid joinKey.") {
        return Cow::Borrowed("Evidence row has no valid joinKey");
    }
    if detail.starts_with("Evidence for ")
        && detail.ends_with(" would overwrite a static attribute.")
    {
        return Cow::Borrowed("Evidence would overwrite a static attribute");
    }
    if let Some((_, rest)) = detail.split_once(" was not captured (")
        && let Some(reason) = rest.strip_suffix("); its facts are missing")
    {
        return Cow::Owned(format!("Not captured ({reason})"));
    }
    Cow::Borrowed(detail)
}

fn matches_question(detail: &str, in_question: &[&str]) -> bool {
    in_question
        .iter()
        .any(|needle| !needle.is_empty() && detail.contains(needle))
}

/// Keeps limits touching items in the question verbatim, and groups repetitive outside limits by
/// `(provider, reason)` with a count and up to three examples.
pub fn group_query_limits<'a>(
    entries: impl IntoIterator<Item = LimitEntry<'a>>,
    in_question: &[&str],
) -> Vec<GroupedLimit<'a>> {
    enum Slot<'a> {
        Direct(LimitEntry<'a>),
        Bucket(usize),
    }
    let mut order: Vec<Slot<'a>> = Vec::new();
    let mut buckets: IndexMap<(&'a str, String), Vec<&'a str>> = IndexMap::new();
    for entry in entries {
        if matches_question(entry.detail, in_question) {
            order.push(Slot::Direct(entry));
            continue;
        }
        let key = (entry.provider, limit_reason(entry.detail).into_owned());
        if let Some(items) = buckets.get_mut(&key) {
            items.push(entry.detail);
        } else {
            let index = buckets.len();
            buckets.insert(key, vec![entry.detail]);
            order.push(Slot::Bucket(index));
        }
    }
    let mut out = Vec::new();
    for slot in order {
        match slot {
            Slot::Direct(entry) => out.push(GroupedLimit::Single {
                provider: entry.provider,
                detail: entry.detail,
            }),
            Slot::Bucket(index) => {
                let ((provider, reason), details) = buckets.get_index(index).expect("bucket");
                if details.len() <= MAX_EXAMPLES {
                    for &detail in details {
                        out.push(GroupedLimit::Single { provider, detail });
                    }
                } else {
                    out.push(GroupedLimit::Group {
                        provider,
                        reason: reason.clone(),
                        count: details.len(),
                        examples: details.iter().copied().take(MAX_EXAMPLES).collect(),
                    });
                }
            }
        }
    }
    out
}

fn label_needles(label: &str) -> Vec<&str> {
    if let Some((file, rest)) = label.rsplit_once(" [")
        && let Some(id) = rest.strip_suffix(']')
    {
        return vec![file, id];
    }
    if let Some((_, rest)) = label.rsplit_once(" (")
        && let Some(loc) = rest.strip_suffix(')')
    {
        let file = loc
            .rsplit_once(':')
            .filter(|(_, line)| !line.is_empty() && line.bytes().all(|b| b.is_ascii_digit()))
            .map_or(loc, |(file, _)| file);
        return vec![file];
    }
    vec![label]
}

pub(crate) fn format_bar_limits(picture: &BarPicture) -> Vec<String> {
    let mut in_question: Vec<&str> = Vec::new();
    for row in &picture.rows {
        in_question.push(&row.file);
        if let Some(id) = row.entity_id.as_deref() {
            in_question.push(id);
        }
        in_question.extend(label_needles(&row.label));
    }
    for label in &picture.not_measured {
        in_question.extend(label_needles(label));
    }
    for file in &picture.unmeasured_files {
        in_question.push(file.as_str());
    }
    let entries = picture.limits.iter().map(|line| {
        if let Some((provider, detail)) = line.split_once(": ") {
            LimitEntry { provider, detail }
        } else {
            LimitEntry {
                provider: "",
                detail: line.as_str(),
            }
        }
    });
    let mut lines = Vec::new();
    for item in group_query_limits(entries, &in_question) {
        match item {
            GroupedLimit::Single { provider, detail } => {
                if provider.is_empty() {
                    lines.push(detail.to_string());
                } else {
                    lines.push(format!("{provider}: {detail}"));
                }
            }
            GroupedLimit::Group {
                provider,
                reason,
                count,
                examples,
            } => {
                let prefix = if provider.is_empty() {
                    String::new()
                } else {
                    format!("{provider}: ")
                };
                lines.push(format!("{prefix}{reason} ({count}):"));
                for example in &examples {
                    lines.push(format!("  - {example}"));
                }
                lines.push(format!("  ... and {} more", count - examples.len()));
            }
        }
    }
    lines
}

#[cfg(test)]
mod tests {
    use archlens_report_model::model::{BarPicture, BarRow};
    use serde_json::json;

    use super::*;

    #[test]
    fn repetitive_out_of_question_limits_group_with_count_and_examples_while_in_question_stays_full()
     {
        let mut limits = vec![
            "changed-functions: Deletion after line 5 in src/hot.ts has no unique enclosing function.".to_string(),
        ];
        for n in 1..=5 {
            limits.push(format!(
                "changed-functions: Deletion after line {n} in other/f{n}.rs has no unique enclosing function."
            ));
        }
        limits.push("cpu-profile: cpu (cpu-profile-by-function) is unknown for 1 of 2 items at step 2: 1 without a row.".to_string());
        let picture = BarPicture {
            title: None,
            lead: None,
            label: None,
            row_label: None,
            query: json!({"v": 1, "steps": []}),
            value: "cpu.selfUs".into(),
            unit: "microseconds".into(),
            compare: None,
            highlight: None,
            rows: vec![BarRow {
                file: "src/hot.ts".into(),
                name: None,
                line: None,
                label: "src/hot.ts".into(),
                value: 10.0,
                compare: None,
                highlight: None,
                later_commits: None,
                current_lines: None,
                entity_id: None,
            }],
            not_measured: vec![],
            gaps: vec![],
            limits: limits.clone(),
            unmeasured_files: vec![],
        };
        let formatted = format_bar_limits(&picture);
        assert_eq!(
            formatted,
            vec![
                "changed-functions: Deletion after line 5 in src/hot.ts has no unique enclosing function.",
                "changed-functions: Deletion has no unique enclosing function (5):",
                "  - Deletion after line 1 in other/f1.rs has no unique enclosing function.",
                "  - Deletion after line 2 in other/f2.rs has no unique enclosing function.",
                "  - Deletion after line 3 in other/f3.rs has no unique enclosing function.",
                "  ... and 2 more",
                "cpu-profile: cpu (cpu-profile-by-function) is unknown for 1 of 2 items at step 2: 1 without a row.",
            ]
        );
        // Complete list remains intact on the model for JSON serialization.
        assert_eq!(picture.limits.len(), 7);
    }
}
