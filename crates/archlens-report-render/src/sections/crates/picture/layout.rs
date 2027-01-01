use std::collections::HashMap;

use serde_json::{Map, Value, json};

use archlens_report_model::sections::CrateGraph;

use crate::picture::{Point, Rect, TextClass, advance};

use super::labels::text_width;
use super::{BAND_PAD, BAND_TOP, Drawn, Placed, Route, RouteLabel};

const PAD_X: f64 = 12.0;

pub(crate) fn layout_input(g: &CrateGraph) -> Value {
    let bands: HashMap<&str, usize> = g
        .bands
        .iter()
        .enumerate()
        .flat_map(|(i, band)| band.members.iter().map(move |member| (member.as_str(), i)))
        .collect();
    let has_modules = g.nodes.iter().any(|node| !node.modules.is_empty());
    let children: Vec<Value> = g
        .nodes
        .iter()
        .map(|node| {
            let sub = node.sub.as_deref().filter(|sub| !sub.is_empty());
            let mut options = Map::new();
            if let Some(partition) = bands.get(node.id.as_str()) {
                options.insert(
                    "elk.partitioning.partition".to_string(),
                    json!(partition.to_string()),
                );
            }
            if node.modules.is_empty() {
                let mut child = json!({
                    "id": node.id,
                    "width": text_width(&node.label, sub) + 2.0 * PAD_X,
                    "height": if sub.is_some() { 46.0 } else { 32.0 },
                });
                if !options.is_empty() {
                    child["layoutOptions"] = Value::Object(options);
                }
                child
            } else {
                let modules: Vec<Value> = node
                    .modules
                    .iter()
                    .map(|module| {
                        let sub = module.sub.as_deref().filter(|sub| !sub.is_empty());
                        json!({
                            "id": module.id,
                            "width": text_width(&module.label, sub) + 20.0,
                            "height": if sub.is_some() { 40.0 } else { 28.0 },
                        })
                    })
                    .collect();
                let max_child_width = modules
                    .iter()
                    .map(|module| module["width"].as_f64().expect("generated module width"))
                    .fold(0.0, f64::max);
                let min_width = text_width(&node.label, sub) + 2.0 * PAD_X;
                let side_pad = 14.0_f64.max(((min_width - max_child_width) / 2.0).ceil());
                let top_pad = if sub.is_some() { 48 } else { 34 };
                options.insert(
                    "elk.padding".to_string(),
                    json!(format!(
                        "[top={top_pad},left={side_pad},bottom=14,right={side_pad}]"
                    )),
                );
                json!({
                    "id": node.id,
                    "layoutOptions": options,
                    "children": modules,
                })
            }
        })
        .collect();
    let edge = |id: &str, from: &str, to: &str, label: Option<&str>| {
        json!({
            "id": id,
            "sources": [from],
            "targets": [to],
            "labels": label.map_or_else(Vec::new, |text| {
                vec![json!({
                    "text": text,
                    "width": advance(TextClass::Label, text) + 6.0,
                    "height": 16.0,
                })]
            }),
        })
    };
    let mut layout_options = json!({
        "elk.algorithm": "layered",
        "elk.direction": "DOWN",
        "elk.edgeRouting": "ORTHOGONAL",
        "elk.randomSeed": "42",
        "elk.spacing.nodeNode": "28",
        "elk.layered.spacing.nodeNodeBetweenLayers": if g.bands.is_empty() { "48" } else { "64" },
        "elk.spacing.edgeEdge": "8",
        "elk.spacing.edgeLabel": "4",
        "elk.edgeLabels.placement": "TAIL",
        "elk.padding": format!(
            "[top={},left={},bottom={},right={}]",
            if g.bands.is_empty() { 12 } else { BAND_TOP as i32 + 8 },
            BAND_PAD as i32 + 8,
            BAND_PAD as i32 + 8,
            BAND_PAD as i32 + 8,
        ),
    });
    if !g.bands.is_empty() {
        layout_options["elk.partitioning.activate"] = json!("true");
    }
    if has_modules {
        layout_options["elk.hierarchyHandling"] = json!("INCLUDE_CHILDREN");
    }
    json!({
        "id": "root",
        "layoutOptions": layout_options,
        "children": children,
        "edges": g.edges.iter().map(|e| edge(&e.id, &e.from, &e.to, e.label.as_deref().filter(|label| !label.is_empty())))
            .chain(g.uses.iter().map(|u| edge(&u.id, &u.from, &u.to, u.label.as_deref().filter(|label| !label.is_empty()))))
            .collect::<Vec<_>>(),
    })
}

pub(crate) fn svg_from_layout(
    graph: &CrateGraph,
    output: &Value,
    label: &str,
    prefix: &str,
) -> String {
    super::draw(graph, &place(graph, output), label, prefix)
}

fn number(object: &Value, key: &str) -> f64 {
    object[key].as_f64().expect("ELK number")
}

fn point(object: &Value) -> Point {
    Point {
        x: number(object, "x"),
        y: number(object, "y"),
    }
}

fn place<'a>(g: &'a CrateGraph, output: &'a Value) -> Placed<'a> {
    let children = output["children"]
        .as_array()
        .expect("validated ELK children");
    let by_id: HashMap<&str, &Value> = children
        .iter()
        .map(|child| (child["id"].as_str().expect("validated child id"), child))
        .collect();
    let crates: Vec<Rect> = g
        .nodes
        .iter()
        .map(|node| {
            let box_ = by_id[node.id.as_str()];
            Rect {
                x: number(box_, "x"),
                y: number(box_, "y"),
                w: number(box_, "width"),
                h: number(box_, "height"),
            }
        })
        .collect();
    let mut modules = indexmap::IndexMap::new();
    for node in &g.nodes {
        if let Some(children) = by_id[node.id.as_str()]
            .get("children")
            .and_then(Value::as_array)
        {
            let parent = by_id[node.id.as_str()];
            for module in children {
                modules.insert(
                    module["id"].as_str().expect("validated module id"),
                    Rect {
                        x: number(parent, "x") + number(module, "x"),
                        y: number(parent, "y") + number(module, "y"),
                        w: number(module, "width"),
                        h: number(module, "height"),
                    },
                );
            }
        }
    }
    let drawn: Vec<Drawn<'_>> = g
        .edges
        .iter()
        .map(Drawn::Dep)
        .chain(g.uses.iter().map(Drawn::Use))
        .collect();
    let origins: HashMap<&str, Point> = std::iter::once(("root", Point { x: 0.0, y: 0.0 }))
        .chain(children.iter().map(|child| {
            (
                child["id"].as_str().expect("validated child id"),
                point(child),
            )
        }))
        .collect();
    let edges: HashMap<&str, &Value> = output["edges"]
        .as_array()
        .expect("validated ELK edges")
        .iter()
        .map(|edge| (edge["id"].as_str().expect("validated edge id"), edge))
        .collect();
    let routes = drawn
        .iter()
        .map(|edge| {
            let laid = edges[edge.id()];
            let container = laid["container"].as_str().unwrap_or("root");
            let origin = origins[container];
            let points = laid["sections"]
                .as_array()
                .expect("validated edge sections")
                .iter()
                .flat_map(|section| {
                    std::iter::once(&section["startPoint"])
                        .chain(section["bendPoints"].as_array().into_iter().flatten())
                        .chain(std::iter::once(&section["endPoint"]))
                        .map(|at| Point {
                            x: number(at, "x") + origin.x,
                            y: number(at, "y") + origin.y,
                        })
                })
                .collect();
            let labels = laid["labels"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|label| RouteLabel {
                    rect: Rect {
                        x: number(label, "x") + origin.x,
                        y: number(label, "y") + origin.y,
                        w: number(label, "width"),
                        h: number(label, "height"),
                    },
                    text: label["text"].as_str().unwrap_or_default().to_string(),
                })
                .collect();
            Route { points, labels }
        })
        .collect();
    Placed {
        crates,
        modules,
        drawn,
        routes,
        width: number(output, "width"),
        height: number(output, "height"),
    }
}
