//! Mirrors `src/cli/diagram.ts`: agent text for the linked diagrams of a saved review.

use super::StackPolicy;

use std::path::Path;

use archlens_core::diagram::encode::{COMPACT_TEXT, DiagramEncoder};
use archlens_store::review_store::read_review_report;

use crate::args::{OptionKind, parse_args};
use crate::print_line;

pub(super) const STACK_POLICY: StackPolicy = StackPolicy::Large;

const HELP: &str = "ArchLens linked diagrams — print agent text from a review report

  node dist/cli/diagram.js --report reviews/pr
  node dist/cli/diagram.js --report reviews/pr --diagram engine-layers
  node dist/cli/diagram.js --report reviews/pr --diagram engine-layers --box UnitLayer

Without --diagram, lists the report's diagrams. The report must have been written by
archlens-review with --links files or a diagrams section in its trusted configuration.

--report dir           Report directory written by archlens-review (its --out)
--diagram id           Diagram overview slice
--box id               One box of that diagram
--help                 Print this help
";

pub(super) fn help() -> String {
    HELP.to_string()
}

// @topic mermaid-diagram-checking
pub fn run(args: &[String]) -> Result<(), String> {
    use OptionKind::{Boolean, String as Text};
    let v = parse_args(
        args,
        &[
            ("report", Text),
            ("diagram", Text),
            ("box", Text),
            ("help", Boolean),
        ],
    )?;
    if v.flag("help") {
        print_line(&help());
        return Ok(());
    }
    let report = v.non_empty("report").ok_or("--report is required.")?;
    if v.non_empty("box").is_some() && v.non_empty("diagram").is_none() {
        return Err("--box requires --diagram.".to_string());
    }
    let data = read_review_report(Path::new(report))
        .map_err(|e| e.to_string())?
        .data;
    let Some(diagrams) = &data.diagrams else {
        return Err("The report has no diagrams section; rerun archlens-review with --links or diagrams config.".to_string());
    };
    let Some(id) = v.non_empty("diagram") else {
        for d in &diagrams.diagrams {
            let doc = d.doc.as_ref().map_or("no diagram read", |doc| &doc.path);
            print_line(&format!("{}\t{doc}\t{}", d.id, d.links.path));
        }
        return Ok(());
    };
    let Some(diagram) = diagrams.diagrams.iter().find(|d| d.id == id) else {
        let ids: Vec<&str> = diagrams.diagrams.iter().map(|d| d.id.as_str()).collect();
        return Err(format!("No diagram {id}; available: {}", ids.join(", ")));
    };
    let Some(box_id) = v.non_empty("box") else {
        print_line(&COMPACT_TEXT.overview(diagrams, diagram));
        return Ok(());
    };
    let Some(found) = diagram.boxes.iter().find(|b| b.id == box_id) else {
        let ids: Vec<&str> = diagram.boxes.iter().map(|b| b.id.as_str()).collect();
        return Err(format!(
            "No box {box_id} in {}; boxes: {}",
            diagram.id,
            ids.join(", ")
        ));
    };
    print_line(&COMPACT_TEXT.r#box(diagrams, diagram, found));
    Ok(())
}
