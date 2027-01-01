//! Expected values are what `dist/report/picture.js` returns for the same inputs.
use archlens_report_model::model::ReportModel;
use sha2::{Digest, Sha256};

use super::geometry::TextClass;
use super::layout::layout_picture;
use super::svg::picture_svg;
use super::wrap::{advance, wrap};
use crate::elk::ElkLayout;
use archlens_report_model::doc::Raw;
use archlens_report_model::records::{ElementKind, PortModel, ReportPicture};

#[test]
fn wraps_and_measures_as_typescript_does() {
    let cases: [(&str, TextClass, f64, &[&str], f64); 8] = [
        (
            "resolveReportElementsFromCapturedSnapshot",
            TextClass::Title,
            120.0,
            &["resolveReport", "Elements", "FromCaptured", "Snapshot"],
            390.0,
        ),
        (
            "std::collections::HashMap<String, Vec<u8>> -> Result<(), Error>",
            TextClass::Label,
            100.0,
            &[
                "std::",
                "collections::",
                "Hash",
                "Map<String,",
                "Vec<u8>> ->",
                "Result<(),",
                "Error>",
            ],
            462.0,
        ),
        (
            "crates/archlens-report/src/picture_route.rs",
            TextClass::Ref,
            90.0,
            &[
                "crates/",
                "archlens-repo",
                "rt/src/",
                "picture_",
                "route.rs",
            ],
            289.0,
        ),
        (
            "Wm MW@% ijlI (frt) [a-b/c]",
            TextClass::Lane,
            60.0,
            &["Wm", "MW@", "% ijlI", "(frt)", "[a-b/", "c]"],
            256.0,
        ),
        (
            "abcdefghijklm",
            TextClass::Label,
            80.0,
            &["abcdefghij", "klm"],
            96.0,
        ),
        (
            "report.model.pictures.elements",
            TextClass::Sub,
            70.0,
            &["report.", "model.", "pictures.", "elements"],
            219.0,
        ),
        (
            "𝄞𝄞𝄞𝄞 é x () , ;",
            TextClass::Badge,
            30.0,
            &["𝄞𝄞𝄞", "𝄞 é", "x", "() ,", " ;"],
            93.0,
        ),
        ("", TextClass::Sub, 10.0, &[""], 0.0),
    ];
    for (value, cls, width, lines, full) in cases {
        assert_eq!(wrap(value, cls, width), lines, "{value:?}");
        assert_eq!(advance(cls, value), full, "{value:?}");
    }
}

/// Crossing wires, a bundle, an in-lane call, a fault, two-line port rows and a zoom link.
const PORTED_PICTURE: &str = r#"{"title":"","baseRevision":"","headRevision":"","terms":[],"lanes":[{"id":"l0","label":"Result<(), Error>/renderFrameResources/crates/x/src/lib.rs/WorkerMessagePayload/gpu","caption":"MW@% Result<(), Error>"},{"id":"l1","label":"load::load::WorkerMessagePayload::Result<(), Error>::WorkerMessagePayload"},{"id":"l2","label":"MW@% WorkerMessagePayload a 𝄞é<&>\"","caption":"𝄞é<&>\" x_y_z, MW@%","context":"c"},{"id":"l3","label":"renderFrameResources 𝄞é<&>\""}],"pictures":[{"id":"p1077","side":"head","title":"std::collections::HashMap<String, Vec<u8>>::gpu::&'a mut Foo<'b>::MW@%","elements":[{"id":"b0","kind":"box","title":"load","lane":"l2","refs":[],"panelId":"box-0","zoom":"detail","inputs":[{"id":"i0","direction":"input","name":"std::collections::HashMap<String, Vec<u8>>","displayType":"Map<string, ReadonlyArray<{ a: number }>>","typeRef":"T","proof":"authored","proofDetail":"","panelId":"p-0-i0"}],"outputs":[{"id":"o0","direction":"output","name":"crates/x/src/lib.rs","displayType":"","proof":"ir-wgsl","proofDetail":"","panelId":"p-0-o0"}]},{"id":"b1","kind":"box","title":"𝄞é<&>\", x_y_z","lane":"l0","refs":["src/a.ts:1","src/b.ts:22"],"panelId":"box-1","marker":"added","inputs":[{"id":"i0","direction":"input","name":"Result<(), Error>","proof":"not-checked","proofDetail":"","panelId":"p-1-i0"},{"id":"i1","direction":"input","name":"&'a mut Foo<'b>","displayType":"@vertex fn main(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32>","proof":"not-checked","proofDetail":"","panelId":"p-1-i1","feedback":[{"arrowId":"z","label":"retry","proof":"fault"}]}],"outputs":[{"id":"o0","direction":"output","name":"𝄞é<&>\"","displayType":"export function f(this: Window, onDone?: (r: Result) => void, n?: number): asserts n is number","proof":"not-checked","proofDetail":"","panelId":"p-1-o0","feedback":[{"arrowId":"z","label":"retry","proof":"ir-wgsl"}]},{"id":"o1","direction":"output","name":"a","displayType":"ArrayBuffer","proof":"not-checked","proofDetail":"","panelId":"p-1-o1"}]},{"id":"a0","kind":"arrow","from":"b1","to":"b0","arrowKind":"channel","refs":[],"panelId":"arrow-0","title":"Result<(), Error>::&'a mut Foo<'b>::gpu::a","fromPort":"o0","toPort":"i0","group":"g","arrowProof":{"proof":"fault","proofDetail":"","typeCheck":{"proof":"authored","detail":"","outType":"(a: string, b: number) => Promise<void>","inType":"export function f(this: Window, onDone?: (r: Result) => void, n?: number): asserts n is number"}}},{"id":"a1","kind":"arrow","from":"b0","to":"b0","arrowKind":"return","refs":[],"panelId":"arrow-1","title":"return: b0 → b0","fromPort":"o0","convert":"𝄞é<&>\" 𝄞é<&>\" load load gpu"},{"id":"a2","kind":"arrow","from":"b1","to":"b1","arrowKind":"render","refs":[],"panelId":"arrow-2","title":"render: b1 → b1","fromPort":"o0","toPort":"i0"},{"id":"a3","kind":"arrow","from":"b1","to":"b0","arrowKind":"return","refs":[],"panelId":"arrow-3","title":"crates/x/src/lib.rs","fromPort":"o1","marker":"added"},{"id":"a4","kind":"arrow","from":"b0","to":"b0","arrowKind":"gpu","refs":[],"panelId":"arrow-4","title":"gpu","fromPort":"o0","toPort":"i0","arrowProof":{"proof":"ir-wgsl","proofDetail":""}}],"level":"overview","overview":"top","bundle":true}],"panels":[],"also":[],"changedFiles":[],"sources":{"base":{},"head":{}}}"#;

#[test]
fn a_ported_picture_renders_byte_for_byte() {
    let model: ReportModel = serde_json::from_str(PORTED_PICTURE).expect("a model");
    let mut elk = ElkLayout::embedded();
    let svg = picture_svg(
        &layout_picture(&model.lanes, &model.types, &model.pictures[0], &mut elk)
            .expect("lays out"),
    );
    assert_eq!(
        format!("{:x}", Sha256::digest(&svg)),
        "f02e0a1df4546656189d99ee91d175b59e34396a7835e462b60c19b328d5950c",
        "{svg}"
    );
}

/// `PORTED_PICTURE` with one change, and what `dist/report` draws or throws for it.
/// Elements 0 and 1 are the boxes `b0` and `b1`; 2 and 5 are the arrows `a0` and `a3`.
#[test]
fn authored_lists_and_errors_are_drawn_or_thrown_as_typescript_does() {
    use serde_json::{Value, json};

    let mut elk = ElkLayout::embedded();
    let mut drawn = |change: &dyn Fn(&mut Value)| {
        let mut authored: Value = serde_json::from_str(PORTED_PICTURE).expect("JSON");
        change(&mut authored);
        let model: ReportModel = serde_json::from_value(authored).expect("a model");
        layout_picture(&model.lanes, &model.types, &model.pictures[0], &mut elk)
            .map(|geometry| format!("{:x}", Sha256::digest(picture_svg(&geometry))))
            .map_err(|e| e.0)
    };
    fn element(model: &mut Value, index: usize) -> &mut Value {
        &mut model["pictures"][0]["elements"][index]
    }
    let labelled = |model: &mut Value, label: Value| {
        model["types"] = json!([{
            "id": "T", "label": label, "kind": "ts", "definition": "d",
            "proof": "authored", "proofDetail": "", "panelId": "tp",
        }]);
    };

    let tags = drawn(&|model| {
        let first = &mut element(model, 0)["inputs"][0];
        first["sourceTag"] = json!(["LIST one", "mm", ["W", null]]);
        first["toTag"] = json!(["LIST", "W", 7]);
        let empty = &mut element(model, 1)["outputs"][1];
        empty["sourceTag"] = json!([]);
        empty["toTag"] = json!([]);
    });
    assert_eq!(
        tags.as_deref(),
        Ok("38e716f1ad0570679b2faf1b955664972aec58a23b3c92b53bf82c6b65a6cdfb")
    );
    for label in [json!(vec!["x"; 60]), json!(5)] {
        assert_eq!(
            drawn(&|model| labelled(model, label.clone())).as_deref(),
            Ok("9ea3c364318234e294d56b39cb035543a92ebaa543fa2aa9150536442b1c5292")
        );
    }

    let mut throws = |change: &dyn Fn(&mut Value), message: &str| {
        assert_eq!(drawn(change), Err(message.to_string()));
    };
    let lane = "Cannot read properties of undefined (reading 'lane')";
    throws(
        &|model| {
            labelled(model, json!(["a", "b"]));
            element(model, 2)["to"] = json!("nowhere");
        },
        "td.label.replace is not a function",
    );
    throws(
        &|model| {
            element(model, 0)["inputs"][0]["displayType"] = json!(5);
            element(model, 2)["to"] = json!("nowhere");
        },
        "raw.replace is not a function",
    );
    throws(
        &|model| {
            element(model, 2)["arrowProof"]["typeCheck"]["outType"] = json!(5);
            element(model, 5)["to"] = json!("nowhere");
        },
        lane,
    );
    throws(
        &|model| {
            model["pictures"][0]["bundles"] = json!([{
                "id": "bx", "arrowIds": ["a0"], "portNames": ["n"], "label": "1 port: n",
                "proof": "authored", "panelId": "bundle-bx",
            }]);
        },
        lane,
    );
}

#[test]
fn layout_refuses_what_typescript_throws_on() {
    let model: ReportModel = serde_json::from_str(PORTED_PICTURE).expect("a model");
    let mut elk = ElkLayout::embedded();
    let mut laid = |change: &dyn Fn(&mut ReportPicture)| {
        let mut picture = model.pictures[0].clone();
        change(&mut picture);
        layout_picture(&model.lanes, &model.types, &picture, &mut elk)
            .map(|_| ())
            .map_err(|e| e.0)
    };
    let port = |set: fn(&mut PortModel)| {
        move |picture: &mut ReportPicture| {
            let ports = picture
                .elements
                .iter_mut()
                .flat_map(|e| e.inputs.iter_mut().chain(&mut e.outputs));
            ports.for_each(set);
        }
    };
    assert_eq!(laid(&|_| {}), Ok(()));
    assert_eq!(
        laid(&port(|p| p.to_tag = Some(Raw::Bool(true)))),
        Err("value is not iterable".to_string())
    );
    assert_eq!(
        laid(&port(|p| p.display_type = Some(Raw::Num(5.0)))),
        Err("raw.replace is not a function".to_string())
    );
    assert_eq!(laid(&port(|p| p.to_tag = Some(Raw::Num(0.0)))), Ok(()));
    let mapped = |out: Raw| {
        move |picture: &mut ReportPicture| {
            let checks = picture
                .elements
                .iter_mut()
                .filter_map(|e| e.arrow_proof.as_mut()?.type_check.as_mut());
            checks.for_each(|check| check.out_type = Some(out.clone()));
        }
    };
    assert_eq!(
        laid(&mapped(Raw::Num(5.0))),
        Err("raw.trim is not a function".to_string())
    );
    assert_eq!(laid(&mapped(Raw::Num(0.0))), Ok(()));
    let nowhere = |picture: &mut ReportPicture| {
        for arrow in &mut picture.elements {
            if arrow.kind == ElementKind::Arrow {
                arrow.to = Some("nowhere".into());
                arrow.backward = None;
            }
        }
    };
    assert_eq!(
        laid(&nowhere),
        Err("Cannot read properties of undefined (reading 'lane')".to_string())
    );
}

#[test]
fn a_box_in_no_lane_is_an_error_not_a_panic() {
    let mut model: ReportModel = serde_json::from_str(PORTED_PICTURE).expect("a model");
    model.pictures[0].elements[0].lane = None;
    let mut elk = ElkLayout::embedded();
    let laid = layout_picture(&model.lanes, &model.types, &model.pictures[0], &mut elk).map(|_| ());
    assert_eq!(
        laid.map_err(|error| error.0),
        Err("box b0 is in no lane of the report".to_string())
    );
}

/// Two wires share a slot of lane 1, and the arrow `1` crossing the empty lane 2 spells its key.
#[test]
fn an_arrow_id_that_spells_a_slot_still_lays_out() {
    use serde_json::{Value, json};

    let boxes = [(0, 6), (1, 3), (3, 6)]
        .into_iter()
        .flat_map(|(lane, rows)| {
            (0..rows).map(move |row| {
                json!({ "id": format!("b{lane}{row}"), "kind": "box", "title": "box",
            "lane": format!("L{lane}"), "row": row, "refs": [], "panelId": "p" })
            })
        });
    let arrows = ["1", "x"].into_iter().map(|id| {
        json!({ "id": id, "kind": "arrow", "arrowKind": "call", "from": "b05", "to": "b35",
        "refs": [], "panelId": "p", "title": id })
    });
    let mut authored: Value = serde_json::from_str(PORTED_PICTURE).expect("JSON");
    authored["lanes"] = (0..4)
        .map(|i| json!({ "id": format!("L{i}"), "label": "lane" }))
        .collect();
    authored["pictures"] = json!([{ "id": "p", "side": "head", "title": "t",
    "laneEmpty": { "L2": "nothing" }, "elements": boxes.chain(arrows).collect::<Vec<_>>() }]);
    let model: ReportModel = serde_json::from_value(authored).expect("a model");
    let mut elk = ElkLayout::embedded();
    assert!(layout_picture(&model.lanes, &model.types, &model.pictures[0], &mut elk).is_ok());
}
