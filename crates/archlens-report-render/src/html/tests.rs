//! The fixtures are hand-written models and the pages `dist/report/html.js` renders from them.

use super::*;

fn render(model: &str) -> ReportPages {
    let model: ReportModel = serde_json::from_str(model).expect("the fixture reads as a model");
    render_report_pages(&model).expect("highlights")
}

/// Byte equality, reporting where two pages part.
fn assert_same(actual: &str, expected: &str) {
    if actual == expected {
        return;
    }
    let at = actual
        .bytes()
        .zip(expected.bytes())
        .take_while(|(a, b)| a == b)
        .count();
    let around = |text: &str| {
        let bytes = &text.as_bytes()[at.saturating_sub(120)..text.len().min(at + 120)];
        String::from_utf8_lossy(bytes).into_owned()
    };
    panic!(
        "pages differ at byte {at}\n rust: {}\n   ts: {}",
        around(actual),
        around(expected)
    );
}

macro_rules! fixture {
    ($name:literal) => {
        (
            include_str!(concat!("testdata/", $name, ".json")),
            include_str!(concat!("testdata/", $name, ".page.html")),
            include_str!(concat!("testdata/", $name, ".diffs.html")),
        )
    };
}

#[test]
fn every_panel_kind_the_outcomes_and_the_file_diffs_match_typescript() {
    let (model, page, diffs) = fixture!("panels");
    let pages = render(model);
    assert_same(&pages.page, page);
    assert_same(&pages.diffs, diffs);
}

#[test]
fn a_single_revision_preview_with_faults_matches_typescript() {
    let (model, page, diffs) = fixture!("single");
    let pages = render(model);
    assert_same(&pages.page, page);
    assert_same(&pages.diffs, diffs);
}

#[test]
fn the_frame_crate_and_time_sections_match_typescript() {
    let (model, page, diffs) = fixture!("late");
    let pages = render(model);
    assert_same(&pages.page, page);
    assert_same(&pages.diffs, diffs);
}

#[test]
fn a_bundle_without_ends_prints_empty_titles_as_typescript_does() {
    let (model, ..) = fixture!("panels");
    let mut model: ReportModel = serde_json::from_str(model).expect("the fixture reads as a model");
    let bundle = model
        .panels
        .iter_mut()
        .find_map(|panel| panel.bundle.as_mut())
        .expect("a bundle panel");
    bundle.from_title = None;
    bundle.to_title = None;
    let page = render_report_pages(&model).expect("highlights").page;
    let section = include_str!("testdata/bundle-without-ends.section.html");
    assert!(page.contains(section.trim_end()), "no such section");
}

#[test]
fn a_null_term_stops_the_render_as_it_does_in_typescript() {
    let (model, ..) = fixture!("single");
    let mut model: ReportModel = serde_json::from_str(model).expect("the fixture reads as a model");
    model.terms = vec![Raw::Null];
    let error = render_report_pages(&model).expect_err("throws");
    assert_eq!(error.0, "Cannot read properties of null (reading 'term')");
}

#[test]
fn port_panel_rejects_non_string_signature_after_terms_are_checked() {
    let (panels_json, ..) = fixture!("panels");
    let panels_model: ReportModel =
        serde_json::from_str(panels_json).expect("the fixture reads as a model");
    let mut port_panel = panels_model
        .panels
        .into_iter()
        .find(|panel| panel.kind == PanelKind::Port)
        .expect("a port panel");
    let port = port_panel.port.as_mut().expect("port model");
    port.derived_type = Some(Raw::Num(1.0));
    port.display_type = None;

    let (single_json, ..) = fixture!("single");
    let mut model: ReportModel =
        serde_json::from_str(single_json).expect("the fixture reads as a model");
    model.panels = vec![port_panel];
    let error = render_report_pages(&model).expect_err("throws");
    assert_eq!(error.0, "fullSig.includes is not a function");

    model.terms = vec![Raw::Null];
    let error = render_report_pages(&model).expect_err("throws");
    assert_eq!(error.0, "Cannot read properties of null (reading 'term')");
}

#[test]
fn highlight_backtrack_failure_renders_escaped_plain_text() {
    let text = format!("{}<\"&>\"##", "r#\"".repeat(3500));
    let mut highlighter = Highlighter::default();
    let err = highlighter
        .highlight_lines("a.rs", &text)
        .expect_err("fixture must trigger HighlightError so the fallback is exercised");
    assert!(
        err.backtrack_limit,
        "expected backtrack_limit error, got: {err}"
    );

    let (model, ..) = fixture!("single");
    let mut model: ReportModel = serde_json::from_str(model).expect("the fixture reads as a model");
    let rs_file = "a.rs".to_string();
    model.sources.head.insert(rs_file.clone(), text);
    let mut renderer = code::CodeCache::new(
        &model.sources,
        &model.changed_files,
        &model.base_revision,
        &model.head_revision,
    );
    let snippet = CodeSnippet {
        side: FlowSide::Head,
        file: rs_file.clone(),
        line: 1,
        end_line: 1,
        rows: vec![CodeRow {
            side: FlowSide::Head,
            line: 1,
            kind: RowKind::Ctx,
            focus: None,
        }],
        quote: None,
        diff_file: None,
        limit: None,
    };
    let html = renderer
        .snippet(&snippet)
        .expect("backtrack limit failure must fall back to plain text");
    assert!(
        html.contains("Syntax highlighting skipped: backtracking limit reached."),
        "fallback snippet must tell the reader why colours are absent"
    );
    assert!(
        html.contains("&lt;&quot;&amp;&gt;&quot;##"),
        "expected HTML-escaped plain line, got: {}",
        &html[html.len().saturating_sub(120)..]
    );
    assert!(
        !html.contains("hljs-"),
        "fallback snippet must render without syntax highlight spans"
    );

    let diff_html = renderer
        .file_diff(&ChangedFile {
            file: rs_file,
            previous_path: None,
            status: ChangeStatus::Modified,
            hunks: Vec::new(),
            stat: String::new(),
            uncaptured: None,
            binary: None,
            excluded: None,
            coarse: None,
            sections: vec![snippet.rows.clone()],
        })
        .expect("file diff must also fall back on backtrack limit");
    assert!(
        diff_html.contains("Syntax highlighting skipped: backtracking limit reached."),
        "fallback file diff must tell the reader why colours are absent"
    );
}

#[test]
fn highlight_non_backtrack_error_is_not_swallowed() {
    let err = HighlightError {
        pattern: "bad(".to_string(),
        message: "syntax error".to_string(),
        backtrack_limit: false,
    };
    let res = code::highlight_or_plain(Err(err), "const x = 1;");
    assert!(
        res.is_err(),
        "non-backtrack highlight errors must propagate"
    );
}

#[test]
fn query_bars_link_full_paths_and_list_missing_measurements() {
    let mut model: ReportModel =
        serde_json::from_str(include_str!("testdata/late.json")).expect("model");
    model.title = "Which new files changed most after reaching this branch?".to_string();
    model.sections.bar_picture = Some(archlens_report_model::model::BarPicture {
        title: None,
        lead: None,
        label: None,
        row_label: None,
        query: serde_json::json!({"v":1,"steps":[]}),
        value: "history.churnAfterAddLines".to_string(),
        unit: "lines".to_string(),
        compare: None,
        highlight: None,
        rows: vec![
            archlens_report_model::model::BarRow {
                file: "src/hot.ts".to_string(),
                name: None,
                line: None,
                label: "src/hot.ts".to_string(),
                value: 2.0,
                compare: None,
                highlight: None,
                later_commits: Some(4),
                current_lines: Some(1),
                entity_id: None,
            },
            archlens_report_model::model::BarRow {
                file: "src/no-head.ts".to_string(),
                name: None,
                line: None,
                label: "src/no-head.ts".to_string(),
                value: 5.0,
                compare: None,
                highlight: None,
                later_commits: None,
                current_lines: None,
                entity_id: None,
            },
        ],
        not_measured: vec!["src/image.bin".to_string()],
        gaps: vec![("git-history-by-file".to_string(), 1)],
        limits: vec!["git-history: binary file".to_string()],
        unmeasured_files: vec![],
    });
    let page = render_report_pages(&model)
        .expect("renders query bars")
        .page;
    assert!(page.contains("<h1>Which new files changed most after reaching this branch?</h1>"));
    assert!(!page.contains("<h2>Query bars</h2>"));
    assert!(page.contains("href=\"diffs.html#src%2Fhot.ts\""));
    assert!(page.contains("<section class=\"picture query-bars\""));
    assert!(page.contains("<div class=\"qb-board qb-single\""));
    assert!(page.contains("Lines changed after a file reached this branch. Work done inside a merged branch counts as part of the addition. A move Git does not recognize as a rename is counted as a new file. For files without a history row, later changes are unknown. Measuring them requires a recorded addition in the selected history and usable Git line counts. Each bar adds up lines added and removed across later commits. Current length counts lines in the captured head."));
    assert!(page.contains("<summary>How this was found</summary>"));
    assert!(page.contains("Value: <code>history.churnAfterAddLines</code> (lines)"));
    assert!(page.contains("2 lines · 4 later commits · 1 lines now"));
    assert!(page.contains(">5 lines</span>"));
    assert!(page.contains("<span class=\"qb-name\">hot.ts</span>"));
    assert!(page.contains("<div class=\"qb-loc\">src/</div>"));
    assert!(page.contains("src/image.bin"));
    assert!(page.contains("git-history-by-file: 1 items not measured"));
    assert!(page.contains(
        r#"<p class="qb-coverage-note">2 of 3 files were measured; the other 1 had no recorded value.</p>"#
    ));
    assert!(page.contains("<h3>Not measured: 1 file</h3>"));
    assert!(!page.contains("Unmeasured by family"));
    assert!(
        page.contains(
            "<h3>Query limits (1)</h3><ul><li>git-history: binary file</li></ul></details>"
        )
    );

    model.sections.bar_picture.as_mut().unwrap().rows.clear();
    let empty = render_report_pages(&model)
        .expect("renders empty query result")
        .page;
    let bars = empty
        .split("<section class=\"picture query-bars\">")
        .nth(1)
        .expect("query bars section")
        .split("</section>")
        .next()
        .expect("query bars content");
    assert!(bars.contains("No measured rows"));
    assert!(!bars.contains("qb-board"));
}
