use archlens_report_model::sections::{ReportTimings, TimePictureGeometry};
use serde_json::{Value, json};

use super::*;

/// Expected geometry and durations as `time-picture.ts` computes them.
const RECORDED: &str = include_str!("recorded.json");

fn rect(r: Rect) -> Value {
    json!([r.x, r.y, r.w, r.h])
}

fn text(t: &TimeTextRun) -> Value {
    let anchor = t.anchor.map(|a| match a {
        TextAnchor::Start => "start",
        TextAnchor::Middle => "middle",
        TextAnchor::End => "end",
    });
    json!([
        t.text,
        t.cls.as_str(),
        t.x,
        t.y,
        t.w,
        anchor,
        t.caution_prefix == Some(true),
        t.muted == Some(true)
    ])
}

fn texts(list: &[TimeTextRun]) -> Vec<Value> {
    list.iter().map(text).collect()
}

fn kind(k: TimeBarKind) -> &'static str {
    match k {
        TimeBarKind::HeatLow => "heatLow",
        TimeBarKind::HeatMid => "heatMid",
        TimeBarKind::HeatHigh => "heatHigh",
        TimeBarKind::Unmeasured => "unmeasured",
        TimeBarKind::Missing => "missing",
    }
}

fn geometry(g: &TimePictureGeometry) -> Value {
    let groups: Vec<Value> = g
        .groups
        .iter()
        .map(|group| {
            let tracks: Vec<Value> = group
                .tracks
                .iter()
                .map(|t| {
                    let bars: Vec<Value> = t
                        .bars
                        .iter()
                        .map(|b| {
                            let leader = b.leader.map(|[a, b]| json!([a.x, a.y, b.x, b.y]));
                            json!([
                                b.bar.as_ref().map(|b| &b.id),
                                b.track_id,
                                b.side.as_str(),
                                kind(b.kind),
                                rect(b.rect),
                                b.panel_id,
                                texts(&b.lines),
                                leader,
                                b.aria_label
                            ])
                        })
                        .collect();
                    let instants: Vec<Value> = t
                        .instants
                        .iter()
                        .map(|i| {
                            json!([
                                i.instant.id,
                                i.line_x,
                                i.point.x,
                                i.point.y,
                                i.line_top,
                                i.line_bottom,
                                text(&i.text),
                                i.panel_id,
                                i.aria_label
                            ])
                        })
                        .collect();
                    json!([
                        t.track.id,
                        t.side.as_str(),
                        rect(t.frame),
                        texts(&t.label_lines),
                        bars,
                        instants
                    ])
                })
                .collect();
            json!([
                group.side.side.as_str(),
                rect(group.frame),
                rect(group.header),
                texts(&group.header_lines),
                tracks
            ])
        })
        .collect();
    let ticks: Vec<Value> = g
        .ticks
        .iter()
        .map(|t| {
            json!([
                t.us,
                t.x,
                t.grid_top,
                t.grid_bottom,
                t.label.as_ref().map(text)
            ])
        })
        .collect();
    json!([
        g.width,
        g.height,
        g.plot_x,
        g.plot_width,
        g.plot_top,
        g.plot_bottom,
        groups,
        ticks,
        texts(&g.axis_label)
    ])
}

/// Numbers compare by value, so `12` and `12.0` are the same.
fn same(a: &Value, b: &Value, at: &str) {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => assert_eq!(x.as_f64(), y.as_f64(), "{at}"),
        (Value::Array(x), Value::Array(y)) => {
            assert_eq!(x.len(), y.len(), "{at}: {a} != {b}");
            for (i, (x, y)) in x.iter().zip(y).enumerate() {
                same(x, y, &format!("{at}.{i}"));
            }
        }
        _ => assert_eq!(a, b, "{at}"),
    }
}

fn recorded() -> Value {
    serde_json::from_str(RECORDED).unwrap()
}

#[test]
fn durations_print_as_typescript_prints_them() {
    for case in recorded()["durations"].as_array().unwrap() {
        let us = case[0].as_f64().unwrap();
        let unit = TimingUnit::from_name(case[1].as_str().unwrap()).unwrap();
        assert_eq!(format_duration(us, unit), case[2].as_str().unwrap(), "{us}");
    }
}

#[test]
fn geometry_matches_typescript() {
    let recorded = recorded();
    let cases = recorded["layouts"].as_array().unwrap();
    assert!(!cases.is_empty());
    for (i, case) in cases.iter().enumerate() {
        let timings: ReportTimings = serde_json::from_value(case["input"].clone()).unwrap();
        same(
            &geometry(&layout_time_picture(&timings)),
            &case["expected"],
            &format!("case {i}"),
        );
    }
}
