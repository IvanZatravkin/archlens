//! Check the emitted viewBox against complete text runs, including inline spans.
use super::{ReportModel, render_report_pages};
use crate::picture::{TextClass, advance, picture_font};
use crate::text::render_report_text;
use regex::Regex;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use unicode_width::UnicodeWidthStr;

fn attribute<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    tag.split_once(&format!(" {name}=\""))?
        .1
        .split_once('"')
        .map(|(v, _)| v)
}

fn number(tag: &str, name: &str) -> f64 {
    attribute(tag, name).unwrap().parse().unwrap()
}

fn unescape_xml(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&amp;", "&")
}

fn check_svg(svg: &str, bars: bool) {
    let (header, body) = svg.split_once('>').unwrap();
    let bounds: Vec<f64> = attribute(header, "viewBox")
        .unwrap()
        .split_whitespace()
        .map(|s| s.parse().unwrap())
        .collect();
    let [left, top, width, height] = bounds[..] else {
        panic!("{header}")
    };
    let runs =
        Regex::new(r#"(?s)transform="translate\(0,([^)]+)\)"|<text([^>]*)>(.*?)</text>"#).unwrap();
    let spans = Regex::new(r"(?s)<tspan([^>]*)>(.*?)</tspan>").unwrap();
    let tags = Regex::new(r"</?tspan[^>]*>").unwrap();
    let mut dy = 0.0;
    let mut boxes = Vec::new();
    for run in runs.captures_iter(body) {
        if let Some(offset) = run.get(1) {
            dy = offset.as_str().parse::<f64>().unwrap();
            continue;
        }
        let class = attribute(&run[2], "class")
            .unwrap_or_default()
            .split_whitespace()
            .next()
            .unwrap_or_default();
        let style = match class {
            "t-lane" => TextClass::Lane,
            "t-caption" => TextClass::Caption,
            "t-sub" | "cband-lbl" => TextClass::Sub,
            "t-note" | "csub" => TextClass::Note,
            "t-label" => TextClass::Label,
            "t-ref" | "flabel" | "clabel" => TextClass::Ref,
            "t-badge" => TextClass::Badge,
            "t-title" | "" => TextClass::Title,
            other => panic!("unmeasured text class {other}"),
        };
        let mut check = |position: &str, text: &str| {
            let text = unescape_xml(&tags.replace_all(text, ""));
            let size = f64::from(picture_font(style).size);
            let w = if bars {
                text.width() as f64 * size * 0.61
            } else {
                advance(style, &text)
            };
            let x = number(position, "x");
            let y = number(position, "y") + dy;
            let start = match attribute(position, "text-anchor") {
                Some("end") => x - w,
                Some("middle") => x - w / 2.0,
                None if matches!(class, "" | "flabel" | "clabel" | "csub") => x - w / 2.0,
                _ => x,
            };
            assert!(
                start >= left
                    && start + w <= left + width
                    && y - size >= top
                    && y + size / 4.0 <= top + height,
                "{text:?} at ({start},{y}), width {w}, outside {header}"
            );
            boxes.push((start, start + w));
        };
        if class == "flabel" {
            // Frame edges give each line its own coordinates.
            let mut lines = spans.captures_iter(&run[3]).peekable();
            assert!(lines.peek().is_some(), "missing frame label coordinates");
            for span in lines {
                check(&span[1], &span[2]);
            }
        } else {
            check(&run[2], &run[3]);
        }
    }
    assert!(!boxes.is_empty(), "no text measured in {header}");
    if bars {
        let rects: Vec<_> = body.split("<rect").skip(1).collect();
        assert_eq!(rects.len(), 2);
        assert_eq!(boxes.len(), 2 * rects.len());
        let (pairs, remainder) = boxes.as_chunks::<2>();
        assert!(remainder.is_empty(), "unpaired measured text bounds");
        for (rect, pair) in rects.iter().zip(pairs) {
            let x = number(rect, "x");
            assert!(pair[0].1 < x && x + number(rect, "width") < pair[1].0);
            assert_eq!(pair[1].0, boxes[1].0, "unaligned values");
        }
        assert_eq!(number(rects[0], "width"), 2.0 * number(rects[1], "width"));
    }
}

#[test]
fn report_svg_text_fits_the_canvas_and_query_columns_stay_separate() {
    let path = "crates/archlens-core/src/execution.rs";
    let wide = "測定<&>/長いファイル名で幅の広い文字を含むソースファイル.rs";
    let mut bars = json!({
        "query": {"v":1, "steps":[["repositoryFiles"], ["attach", {"kind":"git-history-by-file","as":"history"}],
            ["orderBy", {"attr":"history.churnAfterAddLines","direction":"desc"}], ["limit",10]]},
        "value":"history.churnAfterAddLines", "unit":"lines",
        "rows":[{"file":path, "label":path, "value":1969, "laterCommits":6},
            {"file":wide, "label":wide, "value":984.5, "laterCommits":1}],
        "notMeasured":[], "gaps":[], "limits":[]
    });
    let mut mixed: Value = serde_json::from_str(include_str!("testdata/late.json")).unwrap();
    let frames: Value =
        serde_json::from_str(include_str!("../sections/frame/picture/recorded.json")).unwrap();
    mixed["frame"] = frames[0]["frame"].clone();
    mixed["lanes"] = json!([{"id":"ui","label":"UI"}]);
    mixed["pictures"] = json!([{"id":"p","side":"head","title":"Entry","elements":[
        {"id":"b","kind":"box","title":"Load","lane":"ui","refs":["src/load.ts:1"],"panelId":"load"}
    ]}]);
    mixed["barPicture"] = bars.clone();
    mixed["barPicture"]["gaps"] = json!([["git-history-by-file", 2]]);
    mixed["barPicture"]["limits"] = json!([
        "git-history: history (git-history-by-file) is unknown for 2 of 4 items at step 2: 2 without a row."
    ]);
    let page = render_report_pages(&serde_json::from_value(mixed).unwrap())
        .unwrap()
        .page;
    assert!(page.contains("<footer "));
    assert!(page.contains(">1969 lines · 6 later commits</span>"));
    assert!(page.contains(&format!(
        r#"<details class="qb-details query-limits"><summary>{}</summary>"#,
        super::esc("2 of 4 files have no recorded history, so they aren't ranked.")
    )));
    let mut kinds = BTreeSet::new();
    for svg in page.split("<svg").skip(1) {
        let svg = svg.split_once("</svg>").unwrap().0;
        let header = svg.split_once('>').unwrap().0;
        if header.contains(r#"aria-hidden="true""#) {
            continue;
        }
        kinds.insert(attribute(header, "class").unwrap());
        check_svg(svg, false);
    }
    assert_eq!(
        kinds,
        BTreeSet::from(["pic", "pic time-pic", "frame-pic", "pic crates-pic"])
    );

    bars["unit"] = json!("lines added & removed across the selected history");
    let mut query: ReportModel = serde_json::from_value(json!({
        "title":"Recent changes","baseRevision":"aaa","headRevision":"bbb","barPicture":bars,
        "terms":[],"lanes":[],"pictures":[],"panels":[],"also":[{"file":path,"stat":"modified"}],
        "changedFiles":[],"sources":{"base":{},"head":{}}
    }))
    .unwrap();
    let page = render_report_pages(&query).unwrap().page;
    assert!(!page.contains("<footer ") && !page.contains(r#"<details class="also">"#));
    assert!(page.contains(r#"<main class="bars-only">"#));
    assert!(page.contains(
        ">984.5 lines added &amp; removed across the selected history · 1 later commit</span>"
    ));
    let text = render_report_text(&query).unwrap();
    assert!(!text.contains("count scope:") && !text.contains("also changed ("));
    query.note = Some("Files added on this branch.".into());
    let text = render_report_text(&query).unwrap();
    assert!(text.contains("count scope:") && text.contains("also changed (1 "));
}

#[test]
fn before_m13_svg_xml_unescaping_keeps_ampersand_last() {
    assert_eq!(unescape_xml("&amp;lt;"), "&lt;");
}
