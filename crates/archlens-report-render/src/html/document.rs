use archlens_core::js::{encode_uri_component, utf16_slice};
use archlens_core::visual_tokens::token_css;
use archlens_drawing::escape_xml as esc;

use crate::contract_svg::{contract_css_rules, esc_svg};
use crate::html_values::{or_empty, set_text};
use crate::picture::{TextClass, picture_font};
use crate::report_footer::{
    FooterMeta, also_changed, render_footer_html, show_verification_footer, summarize_report_proofs,
};
use archlens_report_model::doc::{Raw, ReportFileError};
use archlens_report_model::js_raw::truthy;
use archlens_report_model::model::{ProofLevel, ReportModel, Section, proof_display};

/// The classes of `PICTURE_FONTS`, in its key order.
const FONT_CLASSES: [TextClass; 8] = [
    TextClass::Lane,
    TextClass::Caption,
    TextClass::Note,
    TextClass::Title,
    TextClass::Sub,
    TextClass::Ref,
    TextClass::Label,
    TextClass::Badge,
];

const SCRIPT: &str = include_str!("script.js");

pub(super) fn authored(value: &Option<Raw>) -> String {
    or_empty(
        set_text(value)
            .map(|text| format!(r#"<p><span class="au">authored</span>{}</p>"#, esc(&text))),
    )
}

fn style() -> String {
    let fonts: Vec<String> = FONT_CLASSES
        .into_iter()
        .map(|cls| {
            let font = picture_font(cls);
            format!(
                ".pic .t-{}{{font-size:{}px;font-weight:{}{}}}",
                cls.as_str(),
                font.size,
                font.weight,
                if font.mono {
                    ";font-family:ui-monospace,SFMono-Regular,Menlo,monospace"
                } else {
                    ""
                }
            )
        })
        .collect();
    format!(
        "{}{}{}{}{}",
        token_css(),
        include_str!("style_before_fonts.css"),
        fonts.join("\n"),
        include_str!("style_after_fonts.css"),
        contract_css_rules()
    )
}

fn document(title: &str, body: &str, script: &str) -> String {
    let script = if script.is_empty() {
        String::new()
    } else {
        format!("<script>{script}</script>")
    };
    format!(
        r#"<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>{}</title><style>{}</style></head><body>{body}{script}</body></html>"#,
        esc(title),
        style()
    )
}

pub(super) fn definition_list(rows: &[(String, String)]) -> String {
    let rows: String = rows
        .iter()
        .map(|(key, value)| format!("<dt>{key}</dt><dd>{value}</dd>"))
        .collect();
    format!(r#"<dl class="timing-meta">{rows}</dl>"#)
}

pub(super) fn row(key: &str, value: impl Into<String>) -> (String, String) {
    (key.to_string(), value.into())
}

/// One authored term as written: a value without the two keys prints them empty.
fn term_entry(term: &Raw) -> Result<String, ReportFileError> {
    let (name, text) = match term {
        Raw::Null => {
            return Err(ReportFileError(
                "Cannot read properties of null (reading 'term')".to_string(),
            ));
        }
        Raw::Map(map) => (map.get("term"), map.get("text")),
        _ => (None, None),
    };
    Ok(format!(
        r#"<div><dt>{}</dt><dd><span class="au">authored</span>{}</dd></div>"#,
        esc_svg(name),
        esc_svg(text)
    ))
}

pub(super) fn render_terms(terms: &[Raw]) -> Result<String, ReportFileError> {
    let terms: String = terms.iter().map(term_entry).collect::<Result<_, _>>()?;
    Ok(if terms.is_empty() {
        terms
    } else {
        format!(r#"<dl class="terms">{terms}</dl>"#)
    })
}

fn rows_only(model: &ReportModel) -> bool {
    model.sections.present().eq([Section::Illustration])
        && model.pictures.is_empty()
        && model.lanes.is_empty()
        && model.types.is_empty()
}

/// An illustration, with or without bars, and nothing drawn that the ledger could count.
fn nothing_to_count(model: &ReportModel) -> bool {
    model.sections.only_illustration_beside_bars()
        && model.pictures.is_empty()
        && model.lanes.is_empty()
        && model.types.is_empty()
}

fn bars_only(model: &ReportModel) -> bool {
    model.sections.query_only()
        && model.pictures.is_empty()
        && model.lanes.is_empty()
        && model.types.is_empty()
}

fn rows_only_footer(model: &ReportModel) -> String {
    let short = |revision: &str| utf16_slice(revision, 0, Some(9));
    let revision = match model
        .revision
        .as_deref()
        .filter(|revision| !revision.is_empty())
    {
        Some(revision) => short(revision),
        None => format!(
            "{}..{}",
            short(&model.base_revision),
            short(&model.head_revision)
        ),
    };
    let parts = if crate::sections::has_pictures(&model.sections) {
        "text, pictures and values"
    } else {
        "text and values"
    };
    let supplies = if model
        .sections
        .present()
        .any(|section| section == Section::Bars)
    {
        format!(
            "the illustration's {parts}. These remain unchecked. The bar values come from queries."
        )
    } else {
        format!("the {parts}. These remain unchecked.")
    };
    format!(
        r#"<footer class="report-footer rows-only-footer"><p class="hint">Source locations exist at {}. The author supplies {supplies}</p></footer>"#,
        esc(&revision)
    )
}

pub(super) fn render_main_page(
    model: &ReportModel,
    terms: &str,
    before: &str,
    pictures: &str,
    after: &str,
    panels: &str,
) -> String {
    let summary = summarize_report_proofs(model);
    let also = if let Some(files) = also_changed(model) {
        let entries: String = files
            .iter()
            .map(|a| {
                let caption = or_empty(a.caption.as_ref().map(|c| {
                    format!(r#" · <span class="au">authored</span>{}"#, esc(c))
                }));
                format!(
                    r#"<li><a class="mono" href="diffs.html#{}" target="_blank">{}</a> {}{caption}</li>"#,
                    encode_uri_component(&a.file),
                    esc(&a.file),
                    esc(&a.stat)
                )
            })
            .collect();
        format!(
            r#"<details class="also"><summary>Also changed: {} files with no element of their own</summary><ul>{entries}</ul></details>"#,
            files.len()
        )
    } else {
        String::new()
    };
    let preview_faults = model.preview_faults == Some(true);
    let banner = if preview_faults {
        format!(
            r#"<div class="preview-fault-banner" role="alert"><span class="pill {}">diagnostic preview</span> Faults detected ({} fault{}). Diagnostic preview only — report check failed.</div>"#,
            proof_display(ProofLevel::Fault).pill_class,
            summary.fault_count,
            if summary.fault_count == 1 { "" } else { "s" }
        )
    } else {
        String::new()
    };
    let is_rows_only = rows_only(model);
    let footer = if show_verification_footer(model) {
        if nothing_to_count(model) && summary.fault_count == 0 && model.preview_faults != Some(true)
        {
            rows_only_footer(model)
        } else {
            render_footer_html(
                &summary,
                FooterMeta {
                    base_revision: &model.base_revision,
                    head_revision: &model.head_revision,
                    revision: model.revision.as_deref(),
                    preview_faults: model.preview_faults,
                },
            )
        }
    } else {
        String::new()
    };
    let lead = or_empty(truthy(&model.lead).map(|lead| {
        format!(
            r#"<p class="lead"><span class="au">authored</span>{}</p>"#,
            esc(lead)
        )
    }));
    let note = or_empty(truthy(&model.note).map(|note| {
        format!(
            r#"<p class="hint"><span class="au">authored</span>{}</p>"#,
            esc(note)
        )
    }));
    let title = esc(&model.title);
    let main_class = if model
        .sections
        .present()
        .any(|kind| kind == Section::Illustration)
    {
        match (is_rows_only, model.revision.is_some()) {
            (true, true) => r#" class="rows-only rows-single""#,
            (true, false) => r#" class="rows-only""#,
            (false, true) => r#" class="rows-single""#,
            _ => "",
        }
    } else if bars_only(model) {
        r#" class="bars-only""#
    } else {
        ""
    };
    document(
        &model.title,
        &format!(
            r#"<main{main_class}><h1>{title}</h1>{banner}{lead}{terms}{before}{pictures}{after}
{also}
{note}{footer}</main>
<aside aria-label="code panel"><button type="button" class="x" aria-label="close">×</button>{panels}</aside>"#
        ),
        SCRIPT,
    )
}

pub(super) fn render_diffs_page(
    title: &str,
    base_short: &str,
    head_short: &str,
    files_html: &str,
) -> String {
    document(
        &format!("{title}: file diffs"),
        &format!(
            r#"<main><h1>{}: full file diffs</h1><p class="hint">{}..{}, from the captured texts.</p>{files_html}</main>"#,
            esc(title),
            base_short,
            head_short
        ),
        "",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use archlens_report_model::model::BarPicture;
    use serde_json::json;

    #[test]
    fn a_page_of_illustration_and_bars_shows_no_ledger_of_zeros() {
        let fixtures: serde_json::Value =
            serde_json::from_str(include_str!("../report_footer/testdata/reasons.json"))
                .expect("fixture");
        let mut model: ReportModel =
            serde_json::from_value(fixtures["model"].clone()).expect("model");
        model.pictures.clear();
        model.lanes.clear();
        model.types.clear();
        model.preview_faults = None;
        model.sections.illustration = Some(
            serde_json::from_value(json!({"content": {"credit": "Kite team"}}))
                .expect("illustration"),
        );
        model.sections.bar_picture = Some(BarPicture {
            title: None,
            lead: None,
            label: None,
            row_label: None,
            query: json!({"v": 1, "steps": []}),
            value: "size".into(),
            unit: "lines".into(),
            compare: None,
            highlight: None,
            rows: vec![],
            not_measured: vec![],
            gaps: vec![],
            limits: vec![],
            unmeasured_files: vec![],
        });
        let page = render_main_page(&model, "", "", "", "", "");
        assert!(page.contains("The bar values come from queries."));
        assert!(!page.contains("arrows (0)"));
    }
}
