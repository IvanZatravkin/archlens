use archlens_drawing::escape_xml as esc;
use archlens_report_model::doc::ReportFileError;
use archlens_report_model::model::{
    CardFact, FactChange, FrameSource, Illustration, IllustrationFrame, IllustrationMode,
    IllustrationRow,
};

use crate::elk::ElkLayout;

fn source_button(frame: &IllustrationFrame<FrameSource>) -> String {
    let anchor = &frame.source.first;
    let side = anchor.side.as_str();
    let range = if anchor.line == anchor.end_line {
        anchor.line.to_string()
    } else {
        format!("{}-{}", anchor.line, anchor.end_line)
    };
    format!(
        r#"<button type="button" class="source-link" data-open="{}">{}:{range}<span class="au-side">@{side}</span> ↗</button>"#,
        esc(&frame.source.panel_id),
        esc(&anchor.file)
    )
}

fn view_html(
    illustration: &Illustration,
    png: &str,
    alt: &str,
    crop: Option<[u32; 4]>,
) -> Result<String, ReportFileError> {
    let image = illustration
        .image(png)
        .ok_or_else(|| ReportFileError(format!("illustration is missing attached image {png}")))?;
    let (left, top, width, height) = crop.map_or((0, 0, image.width, image.height), |c| {
        (c[0], c[1], c[2], c[3])
    });
    let image_width = f64::from(image.width) * 100.0 / f64::from(width);
    let image_left = -f64::from(left) * 100.0 / f64::from(width);
    let image_top = -f64::from(top) * 100.0 / f64::from(height);
    Ok(format!(
        r#"<div class="view" style="aspect-ratio:{width}/{height}"><img src="data:image/png;base64,{}" alt="{}" style="width:{image_width:.6}%;left:{image_left:.6}%;top:{image_top:.6}%"></div>"#,
        esc(&image.base64),
        esc(alt),
    ))
}

fn source_html(frame: &IllustrationFrame<FrameSource>) -> String {
    format!(
        r#"<div class="source"><code>{}</code>{}</div>"#,
        esc(&frame.source.excerpt),
        source_button(frame),
    )
}

fn frame_html(
    illustration: &Illustration,
    frame: &IllustrationFrame<FrameSource>,
    mode: IllustrationMode,
    index: usize,
    crop: Option<[u32; 4]>,
) -> Result<String, ReportFileError> {
    let png = frame
        .png
        .as_deref()
        .ok_or_else(|| ReportFileError("illustration frame has no attached image".into()))?;
    let view = view_html(
        illustration,
        png,
        frame.alt.as_deref().unwrap_or_default(),
        crop,
    )?;
    let source = source_html(frame);
    let badge = if mode == IllustrationMode::Steps {
        format!("<b>{}</b>", index + 1)
    } else {
        String::new()
    };
    Ok(format!(
        r#"<figure><h3>{badge}{}</h3>{view}{source}<figcaption>{}</figcaption></figure>"#,
        esc(&frame.title),
        esc(&frame.caption),
    ))
}

fn sequence_row_html(
    illustration: &Illustration,
    row: &IllustrationRow<FrameSource>,
) -> Result<String, ReportFileError> {
    let count = row.frames.len();
    let frames = row
        .frames
        .iter()
        .enumerate()
        .map(|(i, frame)| frame_html(illustration, frame, row.mode, i, row.crop))
        .collect::<Result<String, _>>()?;
    let title = row
        .title
        .as_deref()
        .map_or_else(String::new, |title| format!("<h2>{}</h2>", esc(title)));
    let notes = if row.notes.is_empty() {
        String::new()
    } else {
        let list = &row.notes;
        let entries: String = list
            .iter()
            .map(|note| {
                format!(
                    "<div class=\"margin\"><h3>{}</h3><p>{}</p></div>",
                    esc(&note.title),
                    esc(&note.text)
                )
            })
            .collect();
        format!("<div class=\"annotations\">{entries}</div>")
    };
    let count_class = format!("n{count}");
    let annotated = if row.notes.is_empty() {
        ""
    } else {
        " annotated"
    };
    Ok(format!(
        r#"<section class="row {count_class}">{title}<div class="layout{annotated}"><div class="strip" style="--n:{count}">{frames}</div>{notes}</div></section>"#
    ))
}

fn fact_html(fact: &CardFact) -> String {
    let changed = fact.change != FactChange::Same;
    let class = match (changed, fact.fault) {
        (true, true) => " changed fault",
        (true, false) => " changed",
        (false, true) => " fault",
        (false, false) => "",
    };
    let mark = if fact.fault {
        "✕"
    } else if changed {
        "~"
    } else {
        ""
    };
    let value = match (&fact.change, fact.value.as_deref()) {
        (FactChange::New, Some(value)) => format!("new: {}", esc(value)),
        (FactChange::Missing, _) | (_, None) => "missing".to_string(),
        (_, Some(value)) => esc(value),
    };
    let mut spoken = Vec::new();
    if fact.fault {
        spoken.push("fault");
    }
    match fact.change {
        FactChange::Same => {}
        FactChange::Changed => spoken.push("changed"),
        FactChange::New => spoken.push("new"),
        FactChange::Missing => spoken.push("missing"),
    }
    let accessible = if spoken.is_empty() {
        String::new()
    } else {
        format!(" <span class=\"sr-only\">({})</span>", spoken.join("; "))
    };
    format!(
        r#"<dl class="fact{class}"><dt><span class="mark" aria-hidden="true">{mark}</span><span>{}</span></dt><dd>{value}{accessible}</dd></dl>"#,
        esc(&fact.label),
    )
}

fn card_html(
    illustration: &Illustration,
    frame: &IllustrationFrame<FrameSource>,
    index: usize,
    crop: Option<[u32; 4]>,
) -> Result<String, ReportFileError> {
    let image = match frame.png.as_deref() {
        Some(png) => view_html(
            illustration,
            png,
            frame.alt.as_deref().unwrap_or_default(),
            crop,
        )?,
        None => String::new(),
    };
    let facts: String = frame.facts.iter().map(fact_html).collect();
    Ok(format!(
        r#"<article class="card"><div class="card-head"><h3 class="card-title"><b>{}</b>{}</h3><p class="card-meta">{}</p></div>{image}{facts}{}</article>"#,
        index + 1,
        esc(&frame.title),
        esc(&frame.caption),
        source_html(frame),
    ))
}

fn card_row_html(
    illustration: &Illustration,
    row: &IllustrationRow<FrameSource>,
) -> Result<String, ReportFileError> {
    let count = row.frames.len();
    let fact_count = row.frames.first().map_or(0, |frame| frame.facts.len());
    let has_media = row.frames.first().is_some_and(|frame| frame.png.is_some());
    let has_fault = row
        .frames
        .iter()
        .flat_map(|frame| &frame.facts)
        .any(|fact| fact.fault);
    let rows = 2 + fact_count + if has_media { 1 } else { 0 };
    let cards_class = if has_media { "has-media" } else { "no-media" };
    let fault_legend = if has_fault {
        " · <span class=\"mark-fault\" aria-hidden=\"true\">✕</span> fault"
    } else {
        ""
    };
    let mut cards = String::new();
    for (index, frame) in row.frames.iter().enumerate() {
        if index > 0 {
            let arrow_index = index;
            cards.push_str(&format!(
                r#"<div class="arrow arrow-{arrow_index}" aria-hidden="true"><span class="arrow-h">→</span><span class="arrow-v">↓</span></div>"#
            ));
        }
        cards.push_str(&card_html(illustration, frame, index, row.crop)?);
    }
    let title = row
        .title
        .as_deref()
        .map_or_else(String::new, |title| format!("<h2>{}</h2>", esc(title)));
    let note = row.note.as_deref().map_or_else(String::new, |note| {
        format!("<p class=\"note\">{}</p>", esc(note))
    });
    Ok(format!(
        r#"<section class="row n{count} cards-row"><div class="seq-head">{title}<span class="legend"><span class="mark-changed" aria-hidden="true">~</span> changed{fault_legend}</span></div>{note}<div class="cards n{count} {cards_class}" style="--rows:{rows}">{cards}</div></section>"#
    ))
}

fn row_html(
    illustration: &Illustration,
    row: &IllustrationRow<FrameSource>,
) -> Result<String, ReportFileError> {
    match row.mode {
        IllustrationMode::Cards => card_row_html(illustration, row),
        IllustrationMode::Steps | IllustrationMode::Compare => sequence_row_html(illustration, row),
    }
}

pub(in crate::sections) fn html(
    illustration: &Illustration,
    _: &mut ElkLayout,
) -> Result<String, ReportFileError> {
    illustration.validate_art()?;
    let rows = illustration
        .content
        .rows
        .iter()
        .map(|row| row_html(illustration, row))
        .collect::<Result<String, _>>()?;
    let has_cards = illustration
        .content
        .rows
        .iter()
        .any(|row| row.mode == IllustrationMode::Cards);
    let credit = if has_cards {
        esc(&illustration.content.credit)
    } else {
        format!("Author images · {}", esc(&illustration.content.credit))
    };
    Ok(format!(
        r#"<style>{}</style><section class="illustration">{rows}<div class="credit"><span>{}</span><span>Open a file name for more code ↗</span></div></section>"#,
        include_str!("style.css"),
        credit
    ))
}
