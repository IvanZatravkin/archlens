use archlens_report_model::contract_proof::select_arrow_bundles;
use archlens_report_model::records::{BundleMode, PictureLevel, ReportElement};

fn element(id: &str, extra: serde_json::Value) -> ReportElement {
    let mut value = serde_json::json!({
        "id": id, "kind": "arrow", "title": id, "refs": [], "panelId": id
    });
    let fields = value.as_object_mut().expect("object");
    fields.extend(extra.as_object().expect("object").clone());
    serde_json::from_value(value).expect("element")
}

#[test]
fn bundle_ports_are_named_from_the_facing_box_side() {
    let port = |id: &str, name: &str| {
        serde_json::json!({
            "id": id, "direction": "input", "name": name,
            "proof": "authored", "proofDetail": "", "panelId": id
        })
    };
    let boxes = [
        element(
            "a",
            serde_json::json!({
                "outputs": [port("o1", "Out one"), port("o2", "Same")],
                "inputs": [port("i1", "wrong side")]
            }),
        ),
        element(
            "b",
            serde_json::json!({
                "inputs": [port("i1", "In one"), port("i2", "Same"), port("i3", "In three")]
            }),
        ),
    ];
    let arrows: Vec<_> = [
        serde_json::json!({ "fromPort": "o1", "toPort": "i1" }),
        serde_json::json!({ "toPort": "i3" }),
        serde_json::json!({ "fromPort": "o2" }),
        serde_json::json!({ "toPort": "i2" }),
        serde_json::json!({ "fromPort": "gone" }),
        serde_json::json!({ "toPort": "gone2" }),
        serde_json::json!({}),
    ]
    .into_iter()
    .enumerate()
    .map(|(index, ports)| {
        let mut arrow = element(&(index + 1).to_string(), ports);
        arrow.title = format!("T {}", arrow.id);
        arrow.from = Some("a".into());
        arrow.to = Some("b".into());
        arrow
    })
    .collect();
    let found = select_arrow_bundles(None, Some(BundleMode::Flag(true)), &arrows, &boxes);
    assert_eq!(
        found[0].port_names,
        ["Out one", "In three", "Same", "gone", "gone2", "T 7"]
    );
    assert_eq!(found[0].label, "7 ports: Out one, In three, Same, +3");
}

#[test]
fn an_absent_end_prints_as_undefined_in_the_key_and_stays_absent() {
    let arrows: Vec<_> = [
        ("1", None, Some("b"), None),
        ("2", Some("undefined"), Some("b"), None),
        ("3", Some("a"), None, Some("g")),
        ("4", Some("a"), None, Some("g")),
    ]
    .into_iter()
    .map(|(id, from, to, group)| {
        let mut arrow = element(id, serde_json::json!({}));
        arrow.from = from.map(str::to_string);
        arrow.to = to.map(str::to_string);
        arrow.group = group.map(str::to_string);
        arrow
    })
    .collect();
    let found: Vec<_> = select_arrow_bundles(None, Some(BundleMode::Flag(true)), &arrows, &[])
        .into_iter()
        .map(|bundle| {
            (
                bundle.key,
                bundle.from,
                bundle.to,
                bundle.arrow_ids.join(","),
            )
        })
        .collect();
    let ends = |end: &str| Some(end.to_string());
    assert_eq!(
        found,
        [
            ("a-undefined-g".into(), ends("a"), None, "3,4".into()),
            ("undefined-b".into(), None, ends("b"), "1,2".into()),
        ]
    );
}

#[test]
fn bundles_follow_group_and_picture_settings() {
    let arrow = |id: &str, extra: serde_json::Value| {
        let mut element = element(id, extra);
        element.from = Some("a".into());
        element.to = Some("b".into());
        element
    };
    let plain: Vec<_> = ["p1", "p2", "p3", "p4"]
        .iter()
        .map(|id| arrow(id, serde_json::json!({ "fromPort": id })))
        .collect();
    let select =
        |level, bundle, arrows: &[ReportElement]| select_arrow_bundles(level, bundle, arrows, &[]);
    assert!(select(None, None, &plain).is_empty());
    assert!(select(None, Some(BundleMode::Auto), &plain[..3]).is_empty());
    let four = select(Some(PictureLevel::Overview), None, &plain);
    assert_eq!(four[0].label, "4 ports: p1, p2, p3, +1");
    assert_eq!(four[0].key, "a-b");
    assert!(
        select(
            Some(PictureLevel::Overview),
            Some(BundleMode::Flag(false)),
            &plain
        )
        .is_empty()
    );
    assert_eq!(
        select(None, Some(BundleMode::Flag(true)), &plain[..2]).len(),
        1
    );

    let mut grouped = vec![
        arrow("g1", serde_json::json!({ "group": "io" })),
        arrow("g2", serde_json::json!({ "group": "io" })),
    ];
    let found = select(None, None, &grouped);
    assert_eq!(
        (found[0].key.as_str(), found[0].label.as_str()),
        ("a-b-io", "io · 2 ports: g1, g2")
    );
    grouped[1].backward = Some(true);
    assert!(select(None, None, &grouped).is_empty());
}
