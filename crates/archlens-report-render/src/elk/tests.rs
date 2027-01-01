use super::{ElkLayout, validate_layout};
use serde_json::{Value, json};
use std::time::Duration;

const SUCCESS_SOURCE: &str = "module.exports = class { layout(input) { return Promise.resolve({ ...input, width: 40, height: 40, children: input.children.map(child => ({ ...child, x: 0, y: 0 })), edges: [] }); } };";

fn graph() -> Value {
    json!({
        "id": "test",
        "layoutOptions": { "elk.algorithm": "layered" },
        "children": [{ "id": "a", "width": 20, "height": 20 }],
        "edges": []
    })
}

#[test]
fn omitted_child_error_names_the_picture_and_child() {
    let source = "module.exports = class { layout() { return Promise.resolve({ id: 'test', width: 40, height: 40, children: [], edges: [] }); } };";
    let mut elk = ElkLayout::from_source(Some(source));
    let error = elk.layout("small crate picture", &graph()).unwrap_err();
    assert!(error.0.contains("small crate picture"));
    assert!(error.0.contains("child a"));
}

#[test]
fn rejects_an_elk_answer_without_a_drawable_edge() {
    let input = json!({
        "id": "test",
        "children": [
            { "id": "a", "width": 20, "height": 20 },
            { "id": "b", "width": 20, "height": 20 }
        ],
        "edges": [{ "id": "ab", "sources": ["a"], "targets": ["b"], "labels": [] }]
    });
    let children = json!([
        { "id": "a", "x": 0, "y": 0, "width": 20, "height": 20 },
        { "id": "b", "x": 40, "y": 0, "width": 20, "height": 20 }
    ]);
    for edges in [json!([]), json!([{ "id": "ab" }])] {
        let answer = json!({
            "id": "test",
            "width": 60,
            "height": 40,
            "children": children.clone(),
            "edges": edges
        });
        assert!(
            validate_layout(&input, answer)
                .unwrap_err()
                .contains("edge ab")
        );
    }
}

#[test]
fn accepts_negative_label_and_bend_positions() {
    let input = json!({
        "id": "test",
        "children": [
            { "id": "a", "width": 20, "height": 20 },
            { "id": "b", "width": 20, "height": 20 }
        ],
        "edges": [{ "id": "ab", "labels": [{ "text": "ab", "width": 20, "height": 16 }] }]
    });
    let answer = json!({
        "id": "test",
        "width": 60,
        "height": 40,
        "children": [
            { "id": "a", "x": 0, "y": 0, "width": 20, "height": 20 },
            { "id": "b", "x": 40, "y": 0, "width": 20, "height": 20 }
        ],
        "edges": [{
            "id": "ab",
            "sections": [{
                "startPoint": { "x": 0, "y": 0 },
                "bendPoints": [{ "x": -0.5, "y": 10 }],
                "endPoint": { "x": 40, "y": 0 }
            }],
            "labels": [{ "text": "ab", "x": -0.5, "y": -0.25, "width": 20, "height": 16 }]
        }]
    });
    assert!(validate_layout(&input, answer).is_ok());
}

#[test]
fn missing_bundle_error_names_the_picture_and_file() {
    let mut elk = ElkLayout::embedded();
    if elk.source.is_some() {
        return;
    }
    let error = elk.layout("small crate picture", &graph()).unwrap_err();
    assert!(error.0.contains("small crate picture"));
    assert!(error.0.contains("node_modules/elkjs/lib/elk.bundled.js"));
}

#[test]
fn serialization_errors_are_reported_instead_of_timing_out() {
    let source = "module.exports = class { layout() { return Promise.resolve({ toJSON() { throw new Error('serialize failure'); } }); } };";
    let mut elk = ElkLayout::from_source(Some(source));
    let error = elk
        .layout_with_limits(
            "bad picture",
            &graph(),
            Duration::from_secs(1),
            256 * 1024 * 1024,
        )
        .unwrap_err();
    assert!(error.0.contains("bad picture"));
    assert!(
        error.0.contains("serialize failure"),
        "unexpected layout error: {}",
        error.0
    );
}

#[test]
fn timed_out_layout_discards_its_engine_before_the_next_layout() {
    let mut elk = ElkLayout::from_source(Some(
        "module.exports = class { layout() { while (true) {} } }",
    ));
    let error = elk
        .layout_with_limits(
            "stopped picture",
            &graph(),
            Duration::from_millis(10),
            256 * 1024 * 1024,
        )
        .unwrap_err();
    assert!(error.0.contains("stopped picture"));
    assert!(error.0.contains("time limit"));
    assert!(elk.engine.is_none());
    elk.source = Some(SUCCESS_SOURCE);
    assert!(elk.layout("next picture", &graph()).is_ok());
}

#[test]
fn memory_limited_layout_discards_its_engine_before_the_next_layout() {
    let mut elk = ElkLayout::from_source(Some(
        "module.exports = class { layout() { const large = new Array(10000000).fill(1); return Promise.resolve(large); } }",
    ));
    let error = elk
        .layout_with_limits("stopped picture", &graph(), Duration::from_secs(60), 1)
        .unwrap_err();
    assert!(error.0.contains("stopped picture"));
    assert!(
        error.0.contains("memory limit"),
        "unexpected layout error: {}",
        error.0
    );
    assert!(elk.engine.is_none());
    elk.source = Some(SUCCESS_SOURCE);
    assert!(elk.layout("next picture", &graph()).is_ok());
}
