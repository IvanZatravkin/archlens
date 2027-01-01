use archlens_core::js::number_to_string as num;
use indexmap::IndexMap;
use serde_json::{Value, json};

use crate::elk::ElkLayout;
use crate::picture::{TextClass, advance, wrap};
use archlens_report_model::doc::ReportFileError;
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::{ProofLevel, proof_display};
use archlens_report_model::sections::{
    FrameAccessModel, FrameResourceVersionNode, FrameStepModel, ReportFrame,
};

use super::edges::EdgeKind;
use super::{BADGE_H, EdgeMeta, LaidRow, NodeMeta, ROW_GAP, RowGeometry, number, printed};

const PAD_X: f64 = 10.0;
const MAX_TEXT_W: f64 = 160.0;
const MAX_ROW_W: f64 = 1100.0;
const MAX_MULTI_ROW_ASPECT: f64 = 2.0;
const MAX_SINGLE_ROW_ASPECT: f64 = 4.5;
const MIN_FRAME_ASPECT: f64 = 0.45;

/// The badge's text and class.
fn badge_info(step: &FrameStepModel) -> Option<(String, &'static str)> {
    let hazard = step.hazard == Some(true);
    let cls = |level: ProofLevel| {
        proof_display(if hazard { ProofLevel::Fault } else { level }).pill_class
    };
    let counted: Vec<_> = step
        .measurements
        .iter()
        .filter(|m| m.recorded_ops.is_some() || m.encoded_passes.is_some())
        .collect();
    if let Some(first) = counted.first() {
        let count = |v: Option<f64>| v.map_or_else(|| "unmeasured".to_string(), num);
        let word = if first.encoded_passes == Some(1.0) {
            "pass"
        } else {
            "passes"
        };
        let extra = if counted.len() > 1 {
            format!(" (+{})", counted.len() - 1)
        } else {
            String::new()
        };
        return Some((
            format!(
                "{} → {} {word}{extra} [measured]",
                count(first.recorded_ops),
                count(first.encoded_passes)
            ),
            cls(ProofLevel::Measured),
        ));
    }
    if let Some(coalesces) = &step.coalesces {
        let text = if matches!(coalesces.proof, ProofLevel::IrWgsl | ProofLevel::CallShape) {
            "coalesces".to_string()
        } else {
            format!("coalesces [{}]", proof_display(coalesces.proof).short_tag)
        };
        return Some((text, cls(coalesces.proof)));
    }
    if !step.measurements.is_empty() {
        return Some((
            "pass count: unmeasured".to_string(),
            cls(ProofLevel::Authored),
        ));
    }
    None
}

/// `${resource}@${version}`.
fn version_key(resource: &str, version: &archlens_report_model::doc::Raw) -> String {
    format!("{resource}@{}", js_string(Some(version)))
}

fn widest(title: &[String], sub: &[String]) -> f64 {
    let title = title.iter().map(|l| advance(TextClass::Title, l));
    let sub = sub.iter().map(|l| advance(TextClass::Sub, l));
    title.chain(sub).fold(0.0, f64::max)
}

fn add_step_node<'a>(geometry: &mut RowGeometry<'a>, step: &'a FrameStepModel) -> (String, String) {
    let step_id = format!("step:{}", step.id);
    let step_title = js_string(Some(&step.title));
    let kind = js_string(Some(&step.kind));
    let title = format!("{}. {step_title}", step.order + 1);
    let guard =
        printed(&step.guard).map_or_else(String::new, |guard| format!(" · {guard} [authored]"));
    let title_lines = wrap(&title, TextClass::Title, MAX_TEXT_W);
    let sub_lines = wrap(&format!("{kind}{guard}"), TextClass::Sub, MAX_TEXT_W);
    let badge = badge_info(step);
    let badge_width = badge
        .as_ref()
        .map_or(0.0, |(text, _)| advance(TextClass::Badge, text) + 14.0);
    let width = widest(&title_lines, &sub_lines).max(badge_width).max(100.0);
    let height = 14.0
        + title_lines.len() as f64 * 18.0
        + sub_lines.len() as f64 * 15.0
        + if badge.is_some() { BADGE_H + 8.0 } else { 0.0 };
    let badge_aria = badge
        .as_ref()
        .map_or_else(String::new, |(text, _)| format!(", {text}"));
    geometry.children.push(json!({
        "id": step_id.clone(),
        "width": width + 2.0 * PAD_X,
        "height": height,
        "layoutOptions": { "elk.partitioning.partition": (2 * step.order + 1).to_string() },
    }));
    geometry.meta.push(NodeMeta {
        id: step_id.clone(),
        step: true,
        aria: format!("step {title}, {kind}{badge_aria}"),
        title_lines,
        sub_lines,
        badge,
        panel_id: &step.panel_id,
        hazard: step.hazard == Some(true),
        seeded: false,
    });
    (step_id, step_title)
}

fn add_resource_node<'a>(
    key: String,
    resources: &IndexMap<String, &'a FrameResourceVersionNode>,
    producer: &IndexMap<String, usize>,
    resource_nodes: &mut IndexMap<String, String>,
    geometry: &mut RowGeometry<'a>,
) -> String {
    let resource = resources[&key];
    let title_lines = wrap(&resource.title, TextClass::Title, MAX_TEXT_W);
    let sub = resource.sub.as_deref().filter(|sub| !sub.is_empty());
    let sub_lines = sub.map_or_else(Vec::new, |text| wrap(text, TextClass::Sub, MAX_TEXT_W));
    let id = format!("res:{key}");
    geometry.children.push(json!({
        "id": id.clone(),
        "width": widest(&title_lines, &sub_lines).max(84.0) + 2.0 * PAD_X,
        "height": 14.0 + title_lines.len() as f64 * 18.0 + sub_lines.len() as f64 * 15.0,
        "layoutOptions": {
            "elk.partitioning.partition": producer
                .get(&key)
                .map_or(0, |producer| 2 * producer + 2)
                .to_string(),
        },
    }));
    let described = sub.map_or_else(String::new, |text| format!(", {text}"));
    geometry.meta.push(NodeMeta {
        id: id.clone(),
        step: false,
        aria: format!("resource {}{described}", resource.title),
        title_lines,
        sub_lines,
        badge: None,
        panel_id: &resource.panel_id,
        hazard: resource.hazard == Some(true),
        seeded: resource.seeded == Some(true),
    });
    resource_nodes.insert(key, id.clone());
    id
}

fn add_access_edge<'a>(
    geometry: &mut RowGeometry<'a>,
    access: &'a FrameAccessModel,
    step_id: &str,
    resource_id: &str,
    step_title: &str,
) {
    let (from, to) = if access.direction == archlens_report_model::records::AccessDirection::Write {
        (step_id, resource_id)
    } else {
        (resource_id, step_id)
    };
    let lines = super::edges::edge_lines(access);
    let label_width = lines
        .iter()
        .map(|line| advance(TextClass::Label, line))
        .fold(0.0, f64::max)
        + 8.0;
    let id = format!("edge:{}", access.id);
    geometry.edges.push(json!({
        "id": id.clone(),
        "sources": [from],
        "targets": [to],
        "labels": [{
            "text": lines.join("\n"),
            "width": label_width,
            "height": 28.0,
        }],
    }));
    geometry.edge_meta.push(EdgeMeta {
        id,
        kind: EdgeKind::of(access),
        access,
        step_title: step_title.to_string(),
    });
}

fn row_geometry<'a>(frame: &'a ReportFrame, steps: &'a [FrameStepModel]) -> RowGeometry<'a> {
    let mut producer: IndexMap<String, usize> = IndexMap::new();
    for step in &frame.steps {
        for write in &step.writes {
            producer
                .entry(version_key(&write.resource, &write.version))
                .or_insert(step.order);
        }
    }
    let resources: IndexMap<String, &FrameResourceVersionNode> = frame
        .resources
        .iter()
        .map(|resource| (version_key(&resource.resource, &resource.version), resource))
        .collect();
    let mut geometry = RowGeometry::default();
    let mut resource_nodes: IndexMap<String, String> = IndexMap::new();

    for step in steps {
        let (step_id, step_title) = add_step_node(&mut geometry, step);
        for access in step.reads.iter().chain(&step.writes) {
            let key = version_key(&access.resource, &access.version);
            let resource_id = match resource_nodes.get(&key) {
                Some(id) => id.clone(),
                None => add_resource_node(
                    key,
                    &resources,
                    &producer,
                    &mut resource_nodes,
                    &mut geometry,
                ),
            };
            add_access_edge(&mut geometry, access, &step_id, &resource_id, &step_title);
        }
    }
    geometry
}

fn row_graph(geometry: &RowGeometry<'_>) -> Value {
    json!({
        "id": "root",
        "layoutOptions": {
            "elk.algorithm": "layered",
            "elk.direction": "RIGHT",
            "elk.edgeRouting": "ORTHOGONAL",
            "elk.randomSeed": "42",
            "elk.separateConnectedComponents": "false",
            "elk.partitioning.activate": "true",
            "elk.spacing.nodeNode": "20",
            "elk.layered.spacing.nodeNodeBetweenLayers": "26",
            "elk.spacing.edgeEdge": "8",
            "elk.spacing.edgeLabel": "4",
            "elk.edgeLabels.placement": "CENTER",
            "elk.padding": "[top=14,left=14,bottom=14,right=14]",
        },
        "children": geometry.children,
        "edges": geometry.edges,
    })
}

/// Lays a row out with ELK and splits it while keeping steps in authored order.
pub(super) fn layout_rows<'a>(
    elk: &mut ElkLayout,
    picture: &str,
    frame: &'a ReportFrame,
    steps: &'a [FrameStepModel],
) -> Result<Vec<LaidRow<'a>>, ReportFileError> {
    let geometry = row_geometry(frame, steps);
    let laid = elk.layout(picture, &row_graph(&geometry))?;
    if number(&laid, "width") <= MAX_ROW_W || steps.len() < 2 {
        return Ok(vec![LaidRow {
            laid,
            geometry,
            steps,
        }]);
    }
    split_row(elk, picture, frame, steps)
}

fn split_row<'a>(
    elk: &mut ElkLayout,
    picture: &str,
    frame: &'a ReportFrame,
    steps: &'a [FrameStepModel],
) -> Result<Vec<LaidRow<'a>>, ReportFileError> {
    let (first, second) = steps.split_at(steps.len().div_ceil(2));
    let mut rows = layout_rows(elk, picture, frame, first)?;
    rows.extend(layout_rows(elk, picture, frame, second)?);
    Ok(rows)
}

pub(super) fn measure(rows: &[LaidRow<'_>]) -> (f64, f64) {
    let width = rows
        .iter()
        .map(|row| number(&row.laid, "width"))
        .fold(300.0, f64::max);
    let height = rows
        .iter()
        .map(|row| number(&row.laid, "height") + ROW_GAP)
        .sum::<f64>()
        - ROW_GAP;
    (width.ceil(), height.max(160.0).ceil())
}

pub(super) fn wrap_rows<'a>(
    elk: &mut ElkLayout,
    picture: &str,
    frame: &'a ReportFrame,
    mut rows: Vec<LaidRow<'a>>,
) -> Result<Vec<LaidRow<'a>>, ReportFileError> {
    loop {
        let (width, height) = measure(&rows);
        let limit = if rows.len() <= 1 {
            MAX_SINGLE_ROW_ASPECT
        } else {
            MAX_MULTI_ROW_ASPECT
        };
        if width / height <= limit {
            break;
        }
        let widest = rows
            .iter()
            .enumerate()
            .filter(|(_, row)| row.steps.len() >= 2)
            .max_by(|(_, left), (_, right)| {
                number(&left.laid, "width").total_cmp(&number(&right.laid, "width"))
            })
            .map(|(index, _)| index);
        let Some(widest) = widest else { break };
        let steps = rows[widest].steps;
        let half = steps.len().div_ceil(2);
        let mut split = layout_rows(elk, picture, frame, &steps[..half])?;
        split.extend(layout_rows(elk, picture, frame, &steps[half..])?);
        let added = split.len();
        let removed: Vec<LaidRow<'a>> = rows.splice(widest..=widest, split).collect();
        let (next_width, next_height) = measure(&rows);
        if next_width / next_height < MIN_FRAME_ASPECT {
            rows.splice(widest..widest + added, removed);
            break;
        }
    }
    Ok(rows)
}
