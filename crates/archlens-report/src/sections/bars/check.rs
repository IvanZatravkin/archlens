use std::collections::HashMap;

use serde_json::Value;

use archlens_query::{EngineQuery, QueryResult};

use super::Checked;
use super::compare::{non_empty_str, parse_compare, parse_highlight, validate_compare_rows};
use super::resolve::{BarPictureSpec, resolve_bar_picture};
use crate::checker::{Checker, keys::Kind};
use archlens_report_model::doc::{Raw, ReportFileError};
use archlens_report_model::records::FlowSide;

pub(in crate::sections) const KEYS: Option<Kind> = Some(Kind::Section {
    captions: &["title", "lead", "label", "rowLabel"],
    fields: &["query", "value", "unit", "compare", "highlight"],
    forbidden: None,
});

fn head_current_lines(
    checker: &Checker<'_>,
    result: &QueryResult,
    value: &str,
) -> HashMap<String, Option<usize>> {
    if value.rsplit('.').next() != Some("churnAfterAddLines") {
        return HashMap::new();
    }
    let mut current_lines = HashMap::new();
    for item in &result.items {
        if item.location.file.is_empty() {
            continue;
        }
        let measured = item
            .attrs
            .as_ref()
            .and_then(|attrs| attrs.get(value))
            .and_then(Value::as_f64)
            .is_some_and(f64::is_finite);
        if measured {
            current_lines.insert(
                item.id.clone(),
                checker
                    .facts
                    .lines(FlowSide::Head, &item.location.file)
                    .map(|lines| lines.len()),
            );
        }
    }
    current_lines
}

pub(in crate::sections) fn check(
    checker: &mut Checker<'_>,
    spec: &Raw,
) -> Result<Checked, ReportFileError> {
    let Some(map) = spec.as_map() else {
        checker.failed("barPicture", "barPicture must be a mapping");
        return Ok(None);
    };
    let Some(query) = map.get("query") else {
        checker.failed("barPicture", "barPicture.query is required");
        return Ok(None);
    };
    let query: Value =
        serde_json::to_value(query).map_err(|error| ReportFileError(error.to_string()))?;
    let Some(value) = non_empty_str(map, "value") else {
        checker.failed(
            "barPicture",
            "barPicture.value must name a measured attribute",
        );
        return Ok(None);
    };
    let Some(unit) = non_empty_str(map, "unit") else {
        checker.failed("barPicture", "barPicture.unit must name the value's unit");
        return Ok(None);
    };
    let compare = match map.get("compare") {
        Some(raw) => match parse_compare(checker, raw) {
            Some(parsed) => Some(parsed),
            None => return Ok(None),
        },
        None => None,
    };
    let highlight = match map.get("highlight") {
        Some(raw) => match parse_highlight(checker, raw, compare.as_ref()) {
            Some(parsed) => Some(parsed),
            None => return Ok(None),
        },
        None => None,
    };
    let Some(engine) = checker.engines.engine_for(FlowSide::Head) else {
        checker.failed("barPicture", "No head query engine is available");
        return Ok(None);
    };
    match engine.query_all(&query) {
        Ok(result) => {
            let mut has_value = false;
            for item in &result.items {
                if let Some(val) = item
                    .attrs
                    .as_ref()
                    .and_then(|attrs| attrs.get(value))
                    .and_then(Value::as_f64)
                    .filter(|n| n.is_finite())
                {
                    if val < 0.0 {
                        checker.failed(
                            "barPicture",
                            format!(
                                "Negative value for {}: {value}={val} cannot be drawn on a 0..max bar scale.",
                                item.id
                            ),
                        );
                        return Ok(None);
                    }
                    has_value = true;
                }
            }
            if !result.items.is_empty() && !has_value && result.unmeasured.is_empty() {
                checker.failed(
                    "barPicture",
                    format!("No query item has a finite `{value}` value."),
                );
                return Ok(None);
            }
            if let Some(cmp) = compare.as_ref()
                && !validate_compare_rows(checker, &result, value, cmp)
            {
                return Ok(None);
            }
            let current_lines = head_current_lines(checker, &result, value);
            let rows = result.items.len();
            let unmeasured = result.unmeasured.len();
            let limits = result.limits.len();
            let picture = resolve_bar_picture(
                BarPictureSpec {
                    title: non_empty_str(map, "title").map(str::to_string),
                    lead: non_empty_str(map, "lead").map(str::to_string),
                    label: non_empty_str(map, "label").map(str::to_string),
                    row_label: non_empty_str(map, "rowLabel").map(str::to_string),
                    query,
                    value: value.to_string(),
                    unit: unit.to_string(),
                    compare,
                    highlight,
                },
                result,
                &current_lines,
                engine.families(),
            );
            checker.passed(
                "barPicture",
                format!("{rows} query rows, {unmeasured} unmeasured groups, {limits} gaps"),
            );
            Ok(Some(picture))
        }
        Err(error) => {
            checker.failed(
                "barPicture",
                format!("Query failed ({}): {}", error.code, error.message),
            );
            Ok(None)
        }
    }
}

#[cfg(test)]
mod tests {
    use std::rc::Rc;

    use archlens_core::ReviewViewsData;
    use archlens_engine::graph::Engine;
    use archlens_types::graph::{ProviderOutput, SnapshotFacts};
    use archlens_types::ts_types::EngineEntity;
    use archlens_types::{Family, JoinKey};
    use serde_json::json;

    use super::*;
    use crate::engine_access::ReportEngines;
    use crate::facts::report_facts;
    use crate::ts_scope::ReportQuery;
    use archlens_report_model::doc::parse_report_file;
    use archlens_report_model::model::BarPicture;
    use archlens_report_model::records::FindingLevel;
    use archlens_report_render::{render_bar_html, render_bar_ledger, render_bar_text};

    const REVIEW: &str = r##"{"schemaVersion":3,"title":"","note":"","inventoryComplete":false,
"artifacts":[],
"review":{"schemaVersion":1,"toolVersion":"","title":"","fingerprint":"fp",
"base":{"label":"","diagnostics":[],"scope":"","inventory":[],"metrics":{"files":0,"nodes":0,"edges":0,"calls":0,"resolvedCalls":0}},
"head":{"label":"","diagnostics":[],"scope":"","inventory":["src/short.ts","src/empty.ts"],"metrics":{"files":0,"nodes":0,"edges":0,"calls":0,"resolvedCalls":0}},
"nodes":[],"edges":[],"files":[],"findings":[],"unknowns":{"base":[],"head":[]},
"sources":{"base":{},"head":{"src/short.ts":"line1\nline2\n","src/empty.ts":""}},
"summary":{"changedFiles":0,"formattingOnly":0,"changedSymbols":0,"addedEdges":0,"removedEdges":0,"impactedUnchanged":0},
"limitations":[]}}"##;

    const HEAD_NOTE: &str = "Current length counts lines in the captured head.";

    struct HeadEngine(Rc<Engine>);

    impl ReportEngines for HeadEngine {
        fn engine_for(&self, side: FlowSide) -> Option<Rc<Engine>> {
            (side == FlowSide::Head).then(|| Rc::clone(&self.0))
        }

        fn query_for(&self, _: FlowSide) -> ReportQuery<'_> {
            unreachable!("barPicture only queries the head engine")
        }
    }

    fn history_item(file: &str, attrs: Value) -> EngineEntity {
        serde_json::from_value(json!({
            "id": format!("git-history:{file}"),
            "kind": "extension",
            "subkind": "git-history-by-file",
            "provider": "git-history",
            "name": file.rsplit('/').next().unwrap_or(file),
            "location": {"file": file, "line": 0, "column": 0},
            "certainty": "observed",
            "attrs": attrs
        }))
        .expect("history entity")
    }

    struct RenderedBars {
        picture: BarPicture,
        html: String,
        text: String,
        ledger: Vec<String>,
        drops: Vec<String>,
    }

    fn check_and_render(value: &str) -> RenderedBars {
        let data: ReviewViewsData = serde_json::from_str(REVIEW).expect("review");
        let engine = Rc::new(
            Engine::new(
                vec![ProviderOutput {
                    provider: "git-history".to_string(),
                    entities: vec![
                        history_item(
                            "src/short.ts",
                            json!({
                                "history.churnAfterAddLines": 5.0,
                                "history.addedLines": 5.0,
                                "history.laterCommitCount": 2,
                                "joinKey": "src/short.ts"
                            }),
                        ),
                        history_item(
                            "src/empty.ts",
                            json!({
                                "history.churnAfterAddLines": 3.0,
                                "history.addedLines": 3.0,
                                "joinKey": "src/empty.ts"
                            }),
                        ),
                        history_item(
                            "src/absent.ts",
                            json!({
                                "history.churnAfterAddLines": 4.0,
                                "history.addedLines": 4.0,
                                "joinKey": "src/absent.ts"
                            }),
                        ),
                    ],
                    collected: ["git-history-by-file".to_string()].into(),
                    ..ProviderOutput::default()
                }],
                SnapshotFacts::default(),
            )
            .with_families([Family {
                kind: "git-history-by-file",
                provider: "git-history",
                key: JoinKey::File,
                link_roles: &[],
            }]),
        );
        let body = format!(
            "format: archlens-report/1\nbaseRevision: directory\nheadRevision: directory\nfingerprint: fp\nbarPicture:\n  query: {{v: 1, steps: [[extensions, {{kind: git-history-by-file}}]]}}\n  value: {value}\n  unit: lines\n"
        );
        let doc = parse_report_file(&body).expect("report");
        let facts = report_facts(&data);
        let engines = HeadEngine(engine);
        let mut checker = Checker::new(&doc, &facts, None, &engines);
        let spec = doc.root.get("barPicture").expect("barPicture spec");
        let picture = check(&mut checker, spec).expect("checks").expect("picture");
        assert!(
            checker
                .findings
                .iter()
                .all(|finding| finding.level == FindingLevel::Pass)
        );
        let rendered_html = render_bar_html(&picture).expect("renders html");
        let rendered_text = render_bar_text(&picture);
        let rendered_ledger = render_bar_ledger(&picture);
        RenderedBars {
            picture,
            html: rendered_html,
            text: rendered_text,
            ledger: rendered_ledger.entries,
            drops: rendered_ledger.drops,
        }
    }

    #[test]
    fn head_lengths_apply_only_to_churn_and_render_in_html_text_and_ledger() {
        let churn = check_and_render("history.churnAfterAddLines");
        assert!(churn.drops.is_empty(), "{:?}", churn.drops);
        let lines_of = |picture: &BarPicture, file: &str| {
            picture
                .rows
                .iter()
                .find(|row| row.file == file)
                .expect("row")
                .current_lines
        };
        assert_eq!(lines_of(&churn.picture, "src/short.ts"), Some(2));
        assert_eq!(lines_of(&churn.picture, "src/empty.ts"), Some(0));
        assert_eq!(lines_of(&churn.picture, "src/absent.ts"), None);
        assert!(churn.html.contains(HEAD_NOTE));
        assert!(churn.text.contains(HEAD_NOTE));
        for (html_label, text_line) in [
            (
                "5 lines · 2 later commits · 2 lines now",
                "src/short.ts\t5 lines · 2 later commits · 2 lines now",
            ),
            (
                "3 lines · 0 lines now",
                "src/empty.ts\t3 lines · 0 lines now",
            ),
            (">4 lines</span>", "src/absent.ts\t4 lines"),
        ] {
            assert!(churn.html.contains(html_label), "missing {html_label}");
            assert!(churn.text.contains(text_line), "missing {text_line}");
            assert!(
                churn.ledger.iter().any(|line| line == text_line),
                "missing ledger line {text_line}"
            );
        }

        let added = check_and_render("history.addedLines");
        assert!(added.drops.is_empty(), "{:?}", added.drops);
        assert!(
            added
                .picture
                .rows
                .iter()
                .all(|row| row.current_lines.is_none())
        );
        assert!(!added.html.contains("lines now"));
        assert!(!added.html.contains(HEAD_NOTE));
        assert!(!added.text.contains("lines now"));
        assert!(!added.text.contains(HEAD_NOTE));
        assert!(added.html.contains("5 lines · 2 later commits"));
        assert!(
            added
                .ledger
                .iter()
                .any(|line| line == "src/short.ts\t5 lines · 2 later commits")
        );
    }
}
