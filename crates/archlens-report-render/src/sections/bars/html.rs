use super::board::board_html;
use super::footer::{footer_note, not_measured_heading, unmeasured_heading_count};
use super::format::{default_hint, format_compare_spec};
use super::picture::{explanation, gap_summary, missing_value};
use crate::elk::ElkLayout;
use crate::query_limits::format_bar_limits;
use archlens_drawing::escape_xml as esc;
use archlens_report_model::doc::ReportFileError;
use archlens_report_model::sections::Bars as Model;

const STYLE: &str = include_str!("style.css");

fn missing_rows(picture: &Model, family: &str, count: usize) -> Option<String> {
    let steps = picture.query["steps"].as_array()?;
    let (alias, _) = picture.value.rsplit_once('.')?;
    let index = steps.iter().position(|step| {
        step[0] == "attach" && step[1]["kind"] == family && step[1]["as"] == alias
    })?;
    let prefix = format!("{alias} ({family}) is unknown for {count} of ");
    let suffix = format!(" items at step {}: {count} without a row.", index + 1);
    let total = picture.limits.iter().find_map(|line| {
        let (_, detail) = line.split_once(": ")?;
        detail
            .strip_prefix(&prefix)?
            .strip_suffix(&suffix)?
            .parse::<usize>()
            .ok()
    })?;
    if count == 0 || total < count {
        return None;
    }
    let noun = if index == 1 && steps[0][0] == "repositoryFiles" {
        "file"
    } else {
        "item"
    };
    let plural = if total == 1 { "" } else { "s" };
    let (verb, exclusion) = if count == 1 {
        ("has", ", so it isn't ranked")
    } else {
        ("have", ", so they aren't ranked")
    };
    let ranked = steps
        .get(index + 1)
        .is_some_and(|step| step[0] == "orderBy" && step[1]["attr"] == picture.value);
    let reason = if ranked { exclusion } else { "" };
    Some(format!(
        "{count} of {total} {noun}{plural} {verb} no recorded {alias}{reason}."
    ))
}

fn limits_summary(picture: &Model) -> String {
    match picture.gaps.as_slice() {
        [] => format!("Query limits ({})", picture.limits.len()),
        [(family, count)] => missing_rows(picture, family, *count)
            .unwrap_or_else(|| not_measured_heading(picture, *count)),
        _ => not_measured_heading(picture, unmeasured_heading_count(picture)),
    }
}

pub(in crate::sections) fn html(
    picture: &Model,
    _: &mut ElkLayout,
) -> Result<String, ReportFileError> {
    let title = picture
        .title
        .as_deref()
        .map(|title| format!("<h2>{}</h2>", esc(title)))
        .unwrap_or_default();
    let intro = match (picture.lead.as_deref(), explanation(picture)) {
        (Some(lead), Some(note)) => {
            format!(
                r#"<p class="qb-lead">{}</p><p class="qb-hint">{}</p>"#,
                esc(lead),
                esc(note)
            )
        }
        (Some(lead), None) => format!(r#"<p class="qb-lead">{}</p>"#, esc(lead)),
        (None, Some(note)) => format!(r#"<p class="qb-hint">{}</p>"#, esc(note)),
        (None, None) => format!(r#"<p class="qb-hint">{}</p>"#, esc(default_hint(picture))),
    };
    let bars = if picture.rows.is_empty() {
        "<p>No measured rows</p>".to_string()
    } else {
        board_html(picture)
    };
    let query = esc(&picture.query.to_string());
    let compare_meta = picture.compare.as_ref().map_or_else(String::new, |c| {
        format!(
            r#"<br/>Compare: <code>{}</code>"#,
            esc(&format_compare_spec(c))
        )
    });
    let query_details = format!(
        r#"<details class="qb-details"><summary>How this was found</summary><p>Query: <code>{query}</code><br/>Value: <code>{}</code> ({}){compare_meta}</p></details>"#,
        esc(&picture.value),
        esc(&picture.unit),
    );
    let not_measured = if picture.not_measured.is_empty() {
        String::new()
    } else {
        let entries: String = picture
            .not_measured
            .iter()
            .map(|label| format!("<li>{}</li>", esc(label)))
            .collect();
        format!(
            r#"<div class="qb-not-measured"><p>{}</p><ul>{entries}</ul></div>"#,
            esc(&missing_value(picture))
        )
    };
    let gaps = if picture.gaps.is_empty() {
        String::new()
    } else {
        let groups: String = picture
            .gaps
            .iter()
            .map(|(family, count)| format!("<li>{}</li>", esc(&gap_summary(family, *count))))
            .collect();
        format!(
            "<h3>{}</h3><ul>{groups}</ul>",
            esc(&not_measured_heading(
                picture,
                unmeasured_heading_count(picture)
            ))
        )
    };
    let limits = if picture.limits.is_empty() {
        String::new()
    } else {
        let entries: String = format_bar_limits(picture)
            .into_iter()
            .map(|gap| format!("<li>{}</li>", esc(&gap)))
            .collect();
        format!(
            "<h3>Query limits ({})</h3><ul>{entries}</ul>",
            picture.limits.len()
        )
    };
    let disclosure = if gaps.is_empty() && limits.is_empty() {
        String::new()
    } else {
        format!(
            r#"<details class="qb-details query-limits"><summary>{}</summary>{gaps}{limits}</details>"#,
            esc(&limits_summary(picture))
        )
    };
    let note = footer_note(picture)
        .map(|text| format!(r#"<p class="qb-coverage-note">{}</p>"#, esc(&text)))
        .unwrap_or_default();
    Ok(format!(
        r#"<style>{STYLE}</style><section class="picture query-bars">{title}{intro}{bars}{not_measured}<div class="qb-footer">{note}{query_details}{disclosure}</div></section>"#,
    ))
}
