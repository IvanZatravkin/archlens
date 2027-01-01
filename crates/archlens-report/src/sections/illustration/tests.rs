use crate::resolve::resolve_report;
use archlens_report_model::doc::parse_report_file;
use archlens_report_model::model::{
    AuthorPng, FactChange, FlowSide, IllustrationMode, ReportModel, ReportResult, valid_png_name,
};
use archlens_report_render::html::render_report_pages;
use archlens_report_render::text::{render_report_text_with_ledger, verify_emitted_report_ledger};

const BASE: &str = r#"{title: Old, png: layer.png, alt: 'A < B', caption: First, anchors: [{at: base, file: main.ts, lines: '2', quote: return}]}"#;
const HEAD: &str = r#"{title: New, png: layer.png, alt: 'A & B', caption: Second, anchors: [{at: head, file: main.ts, lines: '2'}, {at: head, file: main.ts, lines: '1-3'}]}"#;
const CARD: &str = r#"{title: Closed, summary: Breaker is closed, facts: [{label: State, value: closed, fault: true}, {label: Count, value: '1'}], anchors: [{at: head, file: main.ts, lines: '2'}]}"#;
const CARD_REORDERED: &str = r#"{title: Cooling, summary: Waiting for cooldown, facts: [{label: Count, value: '2'}, {label: Warmth, value: warm}], anchors: [{at: head, file: main.ts, lines: '2'}]}"#;
const CARD_REINTRODUCED: &str = r#"{title: Probe, summary: Probe sent, facts: [{label: State, value: open, fault: true}, {label: Count, value: '2'}], anchors: [{at: head, file: main.ts, lines: '2'}]}"#;
const CARD_ART: &str = r#"{title: Painted, summary: Rendered state, png: layer.png, alt: Breaker rendering, facts: [{label: State, value: closed}], anchors: [{at: head, file: main.ts, lines: '2'}]}"#;

fn resolve(row: &str) -> ReportResult {
    resolve_rows(&format!("    - {row}"))
}

fn resolve_rows(rows: &str) -> ReportResult {
    let data = serde_json::from_str(include_str!("../../testdata/resolve/data.json")).unwrap();
    let binding = include_str!("../../testdata/resolve/report.yaml")
        .lines()
        .take(4)
        .collect::<Vec<_>>()
        .join("\n");
    let yaml = format!(
        "{binding}\ntitle: Change\nillustration:\n  credit: Drawn by hand\n  rows:\n{rows}\n"
    );
    resolve_report(&parse_report_file(&yaml).unwrap(), &data, None).unwrap()
}

#[test]
fn card_facts_align_by_label_and_compare_with_the_previous_card() {
    let result = resolve(&format!(
        "cards: [{CARD}, {CARD_REORDERED}, {CARD_REINTRODUCED}]"
    ));
    assert!(result.ok, "{:?}", result.findings);
    let model = result.model.unwrap();
    let illustration = model.sections.illustration.unwrap();
    let row = &illustration.content.rows[0];
    assert_eq!(row.mode, IllustrationMode::Cards);
    assert_eq!(
        row.frames[0]
            .facts
            .iter()
            .map(|fact| fact.label.as_str())
            .collect::<Vec<_>>(),
        vec!["State", "Count", "Warmth"]
    );
    assert_eq!(row.frames[0].facts[0].change, FactChange::Same);
    assert!(row.frames[0].facts[0].fault);
    assert_eq!(row.frames[0].facts[2].change, FactChange::Missing);
    assert!(!row.frames[0].facts[2].fault);
    assert_eq!(row.frames[1].facts[0].change, FactChange::Missing);
    assert_eq!(row.frames[1].facts[1].change, FactChange::Changed);
    assert_eq!(row.frames[1].facts[2].change, FactChange::New);
    assert_eq!(row.frames[2].facts[0].change, FactChange::New);
    assert!(row.frames[2].facts[0].fault);
    assert_eq!(row.frames[2].facts[1].change, FactChange::Same);
    assert_eq!(row.frames[2].facts[2].change, FactChange::Missing);
}

#[test]
fn text_only_cards_skip_art_and_survive_model_round_trip() {
    let result = resolve(&format!("cards: [{CARD}]"));
    assert!(result.ok, "{:?}", result.findings);
    let mut model = result.model.unwrap();
    let mut calls = 0;
    model
        .sections
        .attach_art(&mut |_, _| {
            calls += 1;
            Ok(image(3, 2))
        })
        .unwrap();
    assert_eq!(calls, 0);
    let saved = serde_json::to_string(&model).unwrap();
    let offline: ReportModel = serde_json::from_str(&saved).unwrap();
    let illustration = offline.sections.illustration.unwrap();
    let row = &illustration.content.rows[0];
    assert_eq!(row.frames[0].png, None);
    assert_eq!(row.frames[0].alt, None);
    assert_eq!(row.frames[0].facts[0].change, FactChange::Same);
    assert!(illustration.image("layer.png").is_none());
    assert!(
        offline
            .panels
            .iter()
            .find(|panel| panel.id == row.frames[0].source.panel_id)
            .unwrap()
            .authored
            .is_none()
    );
}

#[test]
fn text_cards_and_picture_rows_share_art_loading_by_actual_use() {
    let result = resolve_rows(&format!(
        "    - cards: [{CARD}]\n    - cards: [{CARD_ART}]\n    - steps: [{HEAD}]"
    ));
    assert!(result.ok, "{:?}", result.findings);
    let mut model = result.model.unwrap();
    let mut loads = Vec::new();
    model
        .sections
        .attach_art(&mut |name, uses| {
            loads.push((name.to_string(), uses));
            Ok(image(3, 2))
        })
        .unwrap();
    assert_eq!(loads, vec![("layer.png".to_string(), 2)]);
    let rows = &model.sections.illustration.as_ref().unwrap().content.rows;
    assert!(rows[0].frames[0].png.is_none());
    assert!(rows[1].frames[0].png.is_some());
    assert!(rows[2].frames[0].png.is_some());
}

fn image(width: u32, height: u32) -> AuthorPng {
    AuthorPng {
        width,
        height,
        base64: "aW1hZ2U=".into(),
    }
}

#[test]
fn repeated_image_keeps_both_sides_and_panel_locations() {
    let result = resolve(&format!("compare: [{BASE}, {HEAD}]"));
    assert!(result.ok, "{:?}", result.findings);
    let mut model = result.model.unwrap();
    assert!(
        render_report_pages(&model)
            .unwrap_err()
            .0
            .contains("layer.png")
    );
    let mut output = render_report_text_with_ledger(&model).unwrap();
    assert!(output.text.contains("main.ts:2-2@base"));
    assert!(output.text.contains("main.ts:2-2@head"));
    assert!(output.text.contains("main.ts:1-3@head"));
    assert!(output.text.contains("[checked quote=\"return\"]"));
    let locations = output
        .ledger
        .snippets
        .values_mut()
        .find(|v| v.len() == 2)
        .unwrap();
    locations.pop();
    assert!(!verify_emitted_report_ledger(&model, &output.ledger).is_empty());

    let mut loads = Vec::new();
    model
        .sections
        .attach_art(&mut |name, uses| {
            loads.push((name.to_string(), uses));
            Ok(image(3, 2))
        })
        .unwrap();
    assert_eq!(loads, vec![("layer.png".to_string(), 2)]);
    let saved = serde_json::to_string(&model).unwrap();
    let offline: ReportModel = serde_json::from_str(&saved).unwrap();
    let page = render_report_pages(&offline).unwrap().page;
    assert!(page.contains("alt=\"A &lt; B\""));
    assert!(page.contains("alt=\"A &amp; B\""));
    assert_eq!(page.matches("data:image/png;base64,aW1hZ2U=").count(), 2);
    let frames = &offline.sections.illustration.as_ref().unwrap().content.rows[0].frames;
    assert_ne!(frames[0].source.panel_id, frames[1].source.panel_id);
    for (i, side, excerpt) in [
        (0, FlowSide::Base, "return 1;"),
        (1, FlowSide::Head, "const value = 2;"),
    ] {
        let source = &frames[i].source;
        assert_eq!(source.excerpt, excerpt);
        let panel = offline
            .panels
            .iter()
            .find(|p| p.id == source.panel_id)
            .unwrap();
        assert_eq!(panel.code[0].side, side);
        assert_eq!(panel.code[0].file, "main.ts");
        assert_eq!((panel.code[0].line, panel.code[0].end_line), (2, 2));
        assert_eq!(
            page.matches(&format!("data-open=\"{}\"", panel.id)).count(),
            1
        );
    }
}

#[test]
fn first_range_keeps_relative_indentation_and_excludes_deleted_lines() {
    let frame = HEAD.replace("lines: '2'", "lines: '1-3'");
    let model = resolve(&format!("steps: [{frame}]")).model.unwrap();
    let rows = model.sections.illustration.unwrap().content.rows;
    assert_eq!(
        rows[0].frames[0].source.excerpt,
        "export function start() {\n    const value = 2;\n    return value;"
    );
}

#[test]
fn bad_shapes_and_locations_withhold_the_model_before_loading_art() {
    for (row, reason) in [
        (
            format!("steps: [{BASE}, {BASE}, {BASE}, {BASE}, {BASE}]"),
            "Split into two titled rows",
        ),
        (
            format!("cards: [{CARD}, {CARD}, {CARD}, {CARD}, {CARD}]"),
            "four cards each",
        ),
        (
            format!("steps: [{HEAD}]").replace("lines: '2'", "lines: '1-4'"),
            "Choose the line",
        ),
        (
            format!("steps: [{BASE}]").replace("quote: return", "quote: missing"),
            "is not in",
        ),
        (
            format!("steps: [{BASE}]").replace("at: base, ", ""),
            "anchor.at",
        ),
        (
            format!("steps: [{HEAD}]").replace("lines: '2'", "lines: '99'"),
            "not a real range",
        ),
        (
            format!("steps: [{HEAD}]").replace("layer.png", "../layer.png"),
            "leaf name",
        ),
        (
            format!("steps: [{HEAD}]").replace("at: head", "unknown: true, at: head"),
            "unknown",
        ),
        (format!("{{steps: [{HEAD}], compare: []}}"), "exactly one"),
        (format!("{{steps: [{HEAD}], note: misplaced}}"), "note"),
        (
            format!("cards: [{CARD}] ").replace("lines: '2'", "lines: '99'"),
            "not a real range",
        ),
        (
            format!("cards: [{CARD}, {CARD_ART}]"),
            "cards must all have",
        ),
        (
            format!("{{crop: [0, 0, 1, 1], cards: [{CARD}]}}"),
            "crop requires card pictures",
        ),
        (
            format!("cards: [{CARD}] ").replace("value: closed", "value: closed, extra: 1"),
            "extra",
        ),
        (
            format!("cards: [{CARD}] ").replace("fault: true", "fault: 'true'"),
            "fault must be a boolean",
        ),
        (
            format!("cards: [{CARD}] ").replace(
                "value: closed",
                "value: closed}, {label: State, value: open",
            ),
            "duplicate fact label",
        ),
        (
            format!("cards: [{CARD}] ").replace("facts: [", "extra: true, facts: ["),
            "extra",
        ),
        (
            format!("cards: [{CARD}] ").replace("anchors:", "png: layer.png, anchors:"),
            "png and alt must be supplied together",
        ),
        (
            format!("{{steps: [{HEAD}], notes: [false]}}"),
            "note must be",
        ),
        (
            format!("{{steps: [{HEAD}], crop: [0,0,0,1]}}"),
            "crop needs",
        ),
        (format!("{{steps: [{HEAD}], title: '  '}}"), "nonblank"),
    ] {
        let result = resolve(&row);
        assert!(!result.ok && result.model.is_none(), "{row}");
        assert!(
            result.findings.iter().any(|f| f.message.contains(reason)),
            "{reason}: {:?}",
            result.findings
        );
    }
}

#[test]
fn geometry_failure_discards_all_art_even_on_reattachment() {
    let other = HEAD.replace("layer.png", "other.png");
    let mut model = resolve(&format!("compare: [{BASE}, {other}]"))
        .model
        .unwrap();
    let sections = &mut model.sections;
    sections.attach_art(&mut |_, _| Ok(image(3, 2))).unwrap();
    let err = sections
        .attach_art(&mut |name, _| Ok(image(if name == "layer.png" { 3 } else { 4 }, 2)))
        .unwrap_err();
    assert!(err.0.contains("common crop"));
    assert!(
        sections
            .illustration
            .as_ref()
            .unwrap()
            .image("layer.png")
            .is_none()
    );
    sections.attach_art(&mut |_, _| Ok(image(3, 2))).unwrap();
    sections.illustration.as_mut().unwrap().content.rows[0].crop = Some([u32::MAX, 0, 2, 1]);
    assert!(
        sections
            .illustration
            .as_ref()
            .unwrap()
            .validate_art()
            .is_err()
    );
    assert!(
        sections
            .attach_art(&mut |_, _| Ok(image(3, 2)))
            .unwrap_err()
            .0
            .contains("crop")
    );
}

#[test]
fn picture_names_are_leaf_png_names() {
    for name in ["overview.png", "stage_2.png", "head-view.png"] {
        assert!(valid_png_name(name), "{name}");
    }
    for name in [
        "../overview.png",
        "folder/view.png",
        "view.PNG",
        "view.png?x=1",
        ".png",
        "a b.png",
    ] {
        assert!(!valid_png_name(name), "{name}");
    }
}
