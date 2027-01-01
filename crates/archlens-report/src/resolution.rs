//! Inputs and panel construction shared by report and section resolution.

pub(crate) mod measured;

use archlens_report_model::doc::{Raw, RawMap, ReportFileError};
use archlens_report_model::js_raw::{js_string, optional_list};
use archlens_report_model::records::{
    CodeSnippet, ExploreItem, FlowSide, PanelKind, ReportPanel, ResolvedAnchor,
};

// @topic report-claim-checking
/// The snippet and explore closures that crate and frame resolution borrow.
pub trait SnippetSource {
    fn snippet(
        &mut self,
        side: FlowSide,
        file: &str,
        line: u32,
        end_line: u32,
        focus: Option<(u32, u32)>,
        quote: Option<&str>,
    ) -> CodeSnippet;

    fn explore(&mut self, anchors: &[ResolvedAnchor]) -> Vec<ExploreItem>;
}

/// `value ?? …`: null counts as absent.
pub(crate) fn non_null<'a>(map: &'a RawMap, key: &str) -> Option<&'a Raw> {
    map.get(key).filter(|v| **v != Raw::Null)
}

pub(crate) fn truthy<'a>(map: &'a RawMap, key: &str) -> Option<&'a Raw> {
    map.get(key).filter(|v| v.truthy())
}

pub(crate) fn truthy_text(map: &RawMap, key: &str) -> Option<String> {
    truthy(map, key).map(|v| js_string(Some(v)))
}

pub(crate) fn maps<'a>(
    value: Option<&'a Raw>,
    expression: &str,
) -> Result<Vec<&'a RawMap>, ReportFileError> {
    Ok(optional_list(value, expression, "map")?
        .iter()
        .filter_map(Raw::as_map)
        .collect())
}

pub(crate) fn panel(id: String, kind: PanelKind, title: String) -> ReportPanel {
    ReportPanel {
        id,
        kind,
        title,
        marker: None,
        moved: None,
        authored: None,
        context: None,
        message: None,
        timing: None,
        frame: None,
        port: None,
        feedback_items: Vec::new(),
        type_def: None,
        arrow_proof: None,
        bundle: None,
        code: Vec::new(),
        explore: Vec::new(),
    }
}

/// `[spec.anchor, ...spec.anchors]` in authored order.
pub(crate) fn collect_spec_anchors(spec: &RawMap) -> Result<Vec<Raw>, ReportFileError> {
    let mut out: Vec<Raw> = spec.get("anchor").into_iter().cloned().collect();
    match spec.get("anchors") {
        None => {}
        Some(Raw::List(list)) => out.extend(list.items.iter().cloned()),
        Some(Raw::Str(text)) => out.extend(text.chars().map(|c| Raw::Str(c.to_string()))),
        Some(Raw::Null) => {
            return Err(ReportFileError(
                "spec.anchors is not iterable (cannot read property null)".into(),
            ));
        }
        Some(_) => {
            return Err(ReportFileError(
                "Spread syntax requires ...iterable[Symbol.iterator] to be a function".into(),
            ));
        }
    }
    Ok(out)
}

/// `text.replace(/[^a-zA-Z0-9_-]/g, '_')`, one `_` per UTF-16 unit.
pub(crate) fn panel_slug(text: &str) -> String {
    text.encode_utf16()
        .map(|unit| match char::from_u32(u32::from(unit)) {
            Some(c) if c.is_ascii_alphanumeric() || c == '_' || c == '-' => c,
            _ => '_',
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{collect_spec_anchors, panel_slug};
    use archlens_report_model::doc::{Raw, RawList, RawMap};

    #[test]
    fn panel_slug_replaces_each_supplementary_utf16_unit() {
        assert_eq!(panel_slug("x😀y"), "x__y");
    }

    #[test]
    fn collected_anchors_keep_empty_singular_and_authored_order() {
        let empty = RawMap::new(0, []);
        assert_eq!(collect_spec_anchors(&empty).unwrap(), Vec::<Raw>::new());

        let plural = Raw::List(RawList {
            id: 2,
            items: vec![Raw::Str("first".into()), Raw::Str("second".into())],
        });
        let plural_only = RawMap::new(1, [("anchors".into(), plural.clone())]);
        assert_eq!(
            collect_spec_anchors(&plural_only).unwrap(),
            vec![Raw::Str("first".into()), Raw::Str("second".into())]
        );

        let singular_and_plural = RawMap::new(
            3,
            [
                ("anchor".into(), Raw::Str("singular".into())),
                ("anchors".into(), plural),
            ],
        );
        assert_eq!(
            collect_spec_anchors(&singular_and_plural).unwrap(),
            vec![
                Raw::Str("singular".into()),
                Raw::Str("first".into()),
                Raw::Str("second".into())
            ]
        );
    }
}
