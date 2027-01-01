use super::super::cargo::Cargo;
use super::super::paths::side_of;
use super::super::spec::{Groups, captured_line, ids, maps, positive_integer, source_of, text_of};
use crate::resolution::SnippetSource;
use archlens_core::{ReviewViewsData, js};
use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::records::FlowSide;
use archlens_report_model::sections::CrateEvidence;

pub(super) fn evidence(
    f: &Cargo<'_>,
    data: &ReviewViewsData,
    spec: &RawMap,
    groups: &Groups<'_>,
    snippets: &mut dyn SnippetSource,
) -> Vec<CrateEvidence> {
    let mut evidence = Vec::new();
    for e in maps(spec, "edges") {
        let Some(map) = e.get("evidence").and_then(Raw::as_map) else {
            continue;
        };
        let (Some(file), Some(line)) = (text_of(map, "file"), positive_integer(map.get("line")))
        else {
            continue;
        };
        let side = text_of(map, "at").and_then(side_of).unwrap_or(
            if text_of(e, "marker") == Some("removed") {
                FlowSide::Base
            } else {
                FlowSide::Head
            },
        );
        // A checked line is a captured line, so it fits.
        let line = line as u32;
        snippets.snippet(side, file, line, line, None, None);
        let text = source_of(data, side, file)
            .and_then(|t| captured_line(t, f64::from(line)))
            .map(js::js_trim)
            .unwrap_or_default();
        let from = text_of(e, "from").unwrap_or_default();
        let to = text_of(e, "to").unwrap_or_default();
        let from_ids = ids(groups, from);
        let to_ids = ids(groups, to);
        let target = f.side_uses(side).iter().find(|u| {
            u.anchor.file == file
                && u.anchor.line == line
                && from_ids.contains(&u.from_crate.as_str())
                && to_ids.contains(&u.to_crate.as_str())
        });
        evidence.push(CrateEvidence {
            from: from.to_string(),
            to: to.to_string(),
            side,
            file: file.to_string(),
            line,
            text: text.to_string(),
            target: target.map(|u| u.to.clone()),
        });
    }
    evidence
}
