use std::collections::{HashMap, HashSet};

use archlens_query::{QueryResult, files_only, requested_families};
use archlens_report_model::model::{BarCompare, BarHighlight, BarPicture, BarRow};
use archlens_types::{EngineEntity, Family};
use serde_json::Value;

use super::compare::{apply_highlight, divisor_for_unit, resolve_compare_value};

pub(super) struct BarPictureSpec {
    pub(super) title: Option<String>,
    pub(super) lead: Option<String>,
    pub(super) label: Option<String>,
    pub(super) row_label: Option<String>,
    pub(super) query: Value,
    pub(super) value: String,
    pub(super) unit: String,
    pub(super) compare: Option<BarCompare>,
    pub(super) highlight: Option<BarHighlight>,
}

fn row_identity(item: &EngineEntity) -> (String, Option<String>, Option<u32>, String) {
    let file = if item.location.file.is_empty() {
        item.name.clone().unwrap_or_else(|| item.id.clone())
    } else {
        item.location.file.clone()
    };
    let is_file = item.kind == "file"
        || item.subkind.as_deref() == Some("git-history-by-file")
        || (item.location.line == 0 && item.qualified_name.is_none());
    let name = (!is_file)
        .then(|| {
            item.qualified_name
                .as_deref()
                .or(item.name.as_deref())
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(str::to_string)
        })
        .flatten();
    let line = (!is_file && item.location.line > 0).then_some(item.location.line);
    let label = match (&name, line) {
        (Some(symbol), Some(line)) => format!("{symbol} ({file}:{line})"),
        (Some(symbol), None) => format!("{symbol} ({file})"),
        (None, _) => file.clone(),
    };
    (file, name, line, label)
}

pub(super) fn resolve_bar_picture(
    spec: BarPictureSpec,
    result: QueryResult,
    current_lines: &HashMap<String, Option<usize>>,
    families: &[Family],
) -> BarPicture {
    // The engine also returns diagnostics for parsers installed on the snapshot.
    // Only file-only recipes can rule out a dependency on language analysis.
    let file_query = files_only(families, &spec.query).expect("checked query");
    let requested = requested_families(families, &spec.query).expect("checked query");
    let primary_divisor = divisor_for_unit(&spec.value, &spec.unit);
    let compare_divisor = spec.compare.as_ref().map_or(1.0, |c| {
        divisor_for_unit(&c.value, c.unit.as_deref().unwrap_or(""))
    });
    let gaps = result
        .unmeasured
        .iter()
        .map(|gap| {
            let source = match &gap.family {
                Some(family) => family.clone(),
                None => format!("{} (no comparable value for {})", gap.provider, gap.name),
            };
            (source, gap.ids.len())
        })
        .collect();
    let later_commits_key = spec.value.rsplit_once('.').map_or_else(
        || "laterCommitCount".to_string(),
        |(alias, _)| format!("{alias}.laterCommitCount"),
    );
    let mut rows = Vec::new();
    let mut not_measured = Vec::new();
    for item in result.items {
        let (file, name, line, label) = row_identity(&item);
        let attrs = item.attrs.as_ref();
        let measured = attrs
            .and_then(|attrs| attrs.get(&spec.value))
            .and_then(Value::as_f64)
            .filter(|number| number.is_finite());
        let later_commits = attrs
            .and_then(|attrs| attrs.get(&later_commits_key))
            .and_then(Value::as_u64);
        match measured {
            Some(raw_value) => {
                let compare_val = spec
                    .compare
                    .as_ref()
                    .map(|c| resolve_compare_value(attrs, c, compare_divisor));
                rows.push(BarRow {
                    file,
                    name,
                    line,
                    label,
                    value: raw_value / primary_divisor,
                    compare: compare_val,
                    highlight: None,
                    later_commits,
                    current_lines: current_lines.get(&item.id).copied().flatten(),
                    entity_id: Some(item.id),
                });
            }
            None => not_measured.push(label),
        }
    }
    apply_highlight(&mut rows, spec.compare.as_ref(), spec.highlight);

    let mut unmeasured_files = Vec::new();
    let mut seen_unmeasured = HashSet::new();
    for gap in &result.unmeasured {
        for id in &gap.ids {
            if let Some(file) = id
                .split_once('#')
                .map(|(head, _)| head)
                .and_then(|head| head.rsplit_once(':').map(|(_, f)| f))
                .filter(|f| !f.is_empty())
                && seen_unmeasured.insert(file.to_string())
            {
                unmeasured_files.push(file.to_string());
            }
        }
    }
    let limits = result
        .limits
        .into_iter()
        .filter(|limit| {
            !file_query
                || limit.provider.is_empty()
                || limit.provider == "repository"
                || requested
                    .iter()
                    .any(|family| family.provider == limit.provider)
                || result
                    .unmeasured
                    .iter()
                    .any(|gap| gap.provider == limit.provider)
        })
        .map(|limit| {
            if limit.provider.is_empty() {
                limit.detail
            } else {
                format!("{}: {}", limit.provider, limit.detail)
            }
        })
        .collect();
    BarPicture {
        title: spec.title,
        lead: spec.lead,
        label: spec.label,
        row_label: spec.row_label,
        query: spec.query,
        value: spec.value,
        unit: spec.unit,
        compare: spec.compare,
        highlight: spec.highlight,
        rows,
        not_measured,
        gaps,
        limits,
        unmeasured_files,
    }
}

#[cfg(test)]
mod tests {
    use archlens_engine::graph::limits::limit;
    use archlens_query::{QueryResult, Unmeasured};
    use archlens_report_render::{Element, layout_bar_picture, render_bar_text};
    use archlens_types::JoinKey;
    use archlens_types::ts_types::EngineEntity;
    use serde_json::json;

    use super::*;

    fn item(id: &str, file: &str, attrs: Value) -> EngineEntity {
        serde_json::from_value(json!({
            "id": id,
            "kind": "extension",
            "subkind": "git-history-by-file",
            "provider": "git-history",
            "name": file.rsplit('/').next().unwrap_or(file),
            "location": {"file": file, "line": 0, "column": 0},
            "certainty": "observed",
            "attrs": attrs
        }))
        .expect("history item")
    }

    #[test]
    fn paths_stay_unique_zero_is_drawn_and_missing_values_are_text_only() {
        let picture = resolve_bar_picture(
            BarPictureSpec {
                title: None,
                lead: None,
                label: None,
                row_label: None,
                query: json!({"v":1,"steps":[["repositoryFiles"], ["attach", {"kind":"git-history-by-file", "as":"history"}]]}),
                value: "history.churnAfterAddLines".to_string(),
                unit: "lines".to_string(),
                compare: None,
                highlight: None,
            },
            QueryResult {
                items: vec![
                    item(
                        "a",
                        "src/a/file.ts",
                        json!({"history.churnAfterAddLines":0}),
                    ),
                    item(
                        "b",
                        "src/b/file.ts",
                        json!({"history.churnAfterAddLines":4}),
                    ),
                    item("c", "src/c/file.ts", json!({"other":9})),
                    item(
                        "d",
                        "src/d/file.ts",
                        json!({"history.churnAfterAddLines":5, "history.laterCommitCount":4}),
                    ),
                ],
                limits: vec![
                    limit("git-history", "uncaptured", "2 paths".into()),
                    limit("rust", "not-collected", "parser unavailable".into()),
                    limit("git-history", "not-collected", "history (git-history-by-file) is unknown for 1 of 4 items at step 2: 1 without a row.".into()),
                ],
                unmeasured: vec![Unmeasured {
                    step: 1,
                    provider: "cpu-profile".to_string(),
                    family: Some("cpu-profile-by-function".to_string()),
                    name: "cpu".to_string(),
                    ids: vec!["d".to_string()],
                }, Unmeasured {
                    step: 2,
                    provider: "git-history".into(),
                    family: Some("git-history-by-file".into()),
                    name: "history".into(),
                    ids: vec!["c".into()],
                }],
            },
            &HashMap::from([
                ("a".to_string(), Some(0)),
                ("b".to_string(), None),
                ("d".to_string(), Some(7)),
            ]),
            &[Family {
                kind: "git-history-by-file",
                provider: "git-history",
                key: JoinKey::File,
                link_roles: &[],
            }],
        );
        let geometry = layout_bar_picture(&picture);
        assert_eq!(
            picture.gaps,
            [
                ("cpu-profile-by-function".to_string(), 1),
                ("git-history-by-file".to_string(), 1),
            ]
        );
        assert_eq!(picture.rows[0].label, "src/a/file.ts");
        assert_eq!(picture.rows[0].current_lines, Some(0));
        assert_eq!(picture.rows[1].label, "src/b/file.ts");
        assert_eq!(picture.rows[1].current_lines, None);
        assert_eq!(picture.rows[2].label, "src/d/file.ts");
        assert_eq!(picture.rows[2].value, 5.0);
        assert_eq!(picture.rows[2].current_lines, Some(7));
        assert_eq!(picture.not_measured, ["src/c/file.ts"]);
        assert!(matches!(&geometry.layers.body[0], Element::Rect(bar) if bar.width.raster == 1.0));
        let value_labels: Vec<&str> = geometry.layers.labels[picture.rows.len()..]
            .iter()
            .map(|label| label.text.as_str())
            .collect();
        assert_eq!(
            value_labels,
            [
                "0 lines · 0 lines now",
                "4 lines",
                "5 lines · 4 later commits · 7 lines now",
            ]
        );
        let text = render_bar_text(&picture);
        assert!(text.contains("src/c/file.ts\tnot measured"));
        assert!(text.contains("src/a/file.ts\t0 lines · 0 lines now\n"));
        assert!(text.contains("src/b/file.ts\t4 lines\n"));
        assert!(text.contains("src/d/file.ts\t5 lines · 4 later commits · 7 lines now\n"));
        assert!(text.contains("Lines changed after a file reached this branch."));
        assert!(text.contains("cpu-profile-by-function: 1 items not measured"));
        assert!(text.contains("git-history-by-file: 1 items not measured"));
        assert!(text.contains("git-history: 2 paths"));
        assert!(!text.contains("parser unavailable"));
    }
}
