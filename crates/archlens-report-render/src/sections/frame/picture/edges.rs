use archlens_core::js::number_to_string as num;
use serde_json::Value;

use crate::contract_svg::proof_wire_classes;
use archlens_drawing::escape_xml as esc;
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::{AccessDirection, ProofLevel, proof_display};
use archlens_report_model::sections::FrameAccessModel;

use super::{EdgeMeta, number, printed};

#[derive(Clone, Copy)]
pub(super) enum EdgeKind {
    Write,
    Read,
    Upload,
}

impl EdgeKind {
    pub(super) fn of(access: &FrameAccessModel) -> Self {
        if access.mode == "cpu-upload" {
            Self::Upload
        } else if access.direction == AccessDirection::Write {
            Self::Write
        } else {
            Self::Read
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Write => "write",
            Self::Read => "read",
            Self::Upload => "upload",
        }
    }
}

pub(super) fn edge_lines(access: &FrameAccessModel) -> [String; 2] {
    let slot = printed(&access.slot).map_or_else(String::new, |s| format!(" {s}"));
    let load = printed(&access.load_op).map_or_else(String::new, |op| format!(" ({op})"));
    let level = if access.hazard == Some(true) {
        ProofLevel::Fault
    } else {
        access.proof
    };
    [
        format!("{}{load}{slot}", access.mode),
        format!("[{}]", proof_display(level).short_tag),
    ]
}

pub(super) fn render_edge(meta: &EdgeMeta<'_>, edge: &Value) -> String {
    let sections = edge["sections"].as_array().expect("validated ELK sections");
    let points: Vec<String> = sections
        .iter()
        .flat_map(|section| {
            std::iter::once(&section["startPoint"])
                .chain(section["bendPoints"].as_array().into_iter().flatten())
                .chain(std::iter::once(&section["endPoint"]))
                .map(|point| format!("{},{}", num(number(point, "x")), num(number(point, "y"))))
        })
        .collect();
    let path = format!("M{}", points.join("L"));
    let labels: String = edge["labels"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|label| {
            let x = number(label, "x");
            let y = number(label, "y");
            let width = number(label, "width");
            let height = number(label, "height");
            let cx = x + width / 2.0;
            let spans: String = label["text"]
                .as_str()
                .unwrap_or_default()
                .split('\n')
                .enumerate()
                .map(|(i, line)| {
                    format!(
                        r#"<tspan x="{}" y="{}">{}</tspan>"#,
                        num(cx),
                        num(y + 11.0 + i as f64 * 13.0),
                        esc(line)
                    )
                })
                .collect();
            format!(
                r#"<rect class="flabel-bg" x="{}" y="{}" width="{}" height="{}" rx="3"/><text class="flabel">{spans}</text>"#,
                num(x),
                num(y),
                num(width),
                num(height),
            )
        })
        .collect();
    let access = meta.access;
    let fault = access.hazard == Some(true) || access.proof == ProofLevel::Fault;
    let kind = meta.kind.as_str();
    let mut cls = vec!["fedge".to_string(), format!("f-{kind}")];
    cls.extend(proof_wire_classes(if fault {
        ProofLevel::Fault
    } else {
        access.proof
    }));
    if fault {
        cls.push("fault".to_string());
    }
    let aria = format!(
        "{kind} {}@{} ({}) in {}",
        js_string(Some(&access.resource_title)),
        js_string(Some(&access.version)),
        access.proof.as_str(),
        meta.step_title
    );
    format!(
        r#"<g class="{}" data-open="{}" tabindex="0" role="button" aria-label="{}"><path class="hit" d="{path}"/><path class="w" d="{path}" marker-end="url(#frame-tip-{})"/>{labels}</g>"#,
        cls.join(" "),
        esc(&access.panel_id),
        esc(&aria),
        if fault { "fault" } else { kind },
    )
}
