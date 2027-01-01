use crate::text_ledger::{Panels, Verifier, Writer};
use archlens_report_model::sections::{
    CardFact, FactChange, FrameSource, Illustration, IllustrationFrame, IllustrationMode,
    IllustrationRow,
};

const CARD_AUTHOR_NOTE: &str = "The author supplies text, pictures and values. Only the source locations and supplied quotes are checked.";

pub(in crate::sections) fn text(value: &Illustration, w: &mut Writer, panels: &Panels<'_>) {
    let content = &value.content;
    let has_cards = content
        .rows
        .iter()
        .any(|row| row.mode == IllustrationMode::Cards);
    let credit_label = if has_cards {
        "Illustration credit"
    } else {
        "Author images"
    };
    w.raw("");
    w.emit(
        "illustration:credit",
        format!("{credit_label} · {}", content.credit),
    );
    for (row_index, row) in content.rows.iter().enumerate() {
        let row_key = format!("illustration:row:{row_index}");
        w.raw("");
        let title = row.title.as_deref().unwrap_or(match row.mode {
            IllustrationMode::Steps => "Steps",
            IllustrationMode::Compare => "Comparison",
            IllustrationMode::Cards => "Cards",
        });
        w.emit(&row_key, format!("  {title}"));
        if let Some(note) = row.note.as_deref() {
            let key = format!("illustration:row-note:{row_index}");
            w.emit(&key, format!("    note: {note}"));
        }
        if row.mode == IllustrationMode::Cards {
            let key = format!("illustration:row-author-note:{row_index}");
            w.emit(&key, format!("    author note: {CARD_AUTHOR_NOTE}"));
        }

        for (frame_index, frame) in row.frames.iter().enumerate() {
            let key = format!("illustration:frame:{row_index}:{frame_index}");
            let panel = panels.get(frame.source.panel_id.as_str()).copied();
            if row.mode == IllustrationMode::Cards {
                text_card_frame(row, frame, frame_index + 1, w, panel, &key);
                continue;
            }
            let number = if row.mode == IllustrationMode::Steps {
                format!("{}. ", frame_index + 1)
            } else {
                String::new()
            };
            w.emit(&key, format!("    {number}{}", frame.title));
            if let Some(alt) = &frame.alt {
                w.emit(&key, format!("      alt: {alt}"));
            }
            if let Some(png) = &frame.png {
                w.emit(&key, format!("      {}", image_label(png, row.crop)));
            }
            text_frame_source(w, &key, panel, &frame.source.excerpt);
            w.emit(&key, format!("      caption: {}", frame.caption));
        }
        for (note_index, note) in row.notes.iter().enumerate() {
            let key = format!("illustration:note:{row_index}:{note_index}");
            w.emit(&key, format!("    note: {} — {}", note.title, note.text));
        }
    }
}

pub(in crate::sections) fn ledger(
    value: &Illustration,
    check: &mut Verifier<'_>,
    panels: &Panels<'_>,
) {
    let has_cards = value
        .content
        .rows
        .iter()
        .any(|row| row.mode == IllustrationMode::Cards);
    let credit_label = if has_cards {
        "Illustration credit"
    } else {
        "Author images"
    };
    check.lines(
        "illustration:credit",
        "illustration credit",
        &[format!("{credit_label} · {}", value.content.credit)],
    );
    for (row_index, row) in value.content.rows.iter().enumerate() {
        let row_key = format!("illustration:row:{row_index}");
        let title = row.title.as_deref().unwrap_or(match row.mode {
            IllustrationMode::Steps => "Steps",
            IllustrationMode::Compare => "Comparison",
            IllustrationMode::Cards => "Cards",
        });
        check.lines(
            &row_key,
            &format!("illustration row {}", row_index + 1),
            &[format!("  {title}")],
        );
        if let Some(note) = row.note.as_deref() {
            let key = format!("illustration:row-note:{row_index}");
            check.lines(
                &key,
                &format!("illustration row {} note", row_index + 1),
                &[format!("note: {note}")],
            );
        }
        if row.mode == IllustrationMode::Cards {
            let key = format!("illustration:row-author-note:{row_index}");
            check.lines(
                &key,
                "illustration card author note",
                &[format!("author note: {CARD_AUTHOR_NOTE}")],
            );
        }
        if row.mode == IllustrationMode::Cards {
            ledger_card_frames(row, row_index, check, panels);
        } else {
            ledger_frames(row, row_index, check, panels);
        }
        for (note_index, note) in row.notes.iter().enumerate() {
            let key = format!("illustration:note:{row_index}:{note_index}");
            check.prose(
                &key,
                &format!("illustration note {}", note_index + 1),
                &[format!("note: {} — {}", note.title, note.text)],
            );
        }
    }
}

fn text_card_frame(
    row: &IllustrationRow<FrameSource>,
    frame: &IllustrationFrame<FrameSource>,
    number: usize,
    w: &mut Writer,
    panel: Option<&archlens_report_model::records::ReportPanel>,
    key: &str,
) {
    w.emit(key, format!("    {number}. {}", frame.title));
    w.emit(key, format!("      summary: {}", frame.caption));
    for fact in &frame.facts {
        w.emit(key, format!("      {}", card_fact_line(fact)));
    }
    if let Some(alt) = &frame.alt {
        w.emit(key, format!("      alt: {alt}"));
    }
    if let Some(png) = &frame.png {
        w.emit(key, format!("      {}", image_label(png, row.crop)));
    }
    text_frame_source(w, key, panel, &frame.source.excerpt);
}

fn text_frame_source(
    w: &mut Writer,
    key: &str,
    panel: Option<&archlens_report_model::records::ReportPanel>,
    excerpt: &str,
) {
    w.indented_snippets(key, panel, "      source: ");
    if excerpt.is_empty() {
        w.emit(key, "      excerpt: (empty)".to_string());
    } else {
        for line in excerpt.split('\n') {
            w.emit(key, format!("      | {line}"));
        }
    }
}

fn card_fact_line(fact: &CardFact) -> String {
    let change = match fact.change {
        FactChange::Same => "same",
        FactChange::Changed => "~ changed",
        FactChange::New => "new",
        FactChange::Missing => "missing",
    };
    let status = if fact.fault {
        format!("✕ fault · {change}")
    } else {
        change.to_string()
    };
    match (&fact.change, &fact.value) {
        (FactChange::Missing, _) | (_, None) => format!("{status} · {}", fact.label),
        (_, Some(value)) => format!("{status} · {}: {value}", fact.label),
    }
}

fn image_label(png: &str, crop: Option<[u32; 4]>) -> String {
    match crop {
        Some([x, y, w, h]) => format!("Author image · {png} · crop {x},{y},{w},{h}"),
        None => format!("Author image · {png}"),
    }
}

fn ledger_frames(
    row: &IllustrationRow<FrameSource>,
    row_index: usize,
    check: &mut Verifier<'_>,
    panels: &Panels<'_>,
) {
    for (frame_index, frame) in row.frames.iter().enumerate() {
        let key = format!("illustration:frame:{row_index}:{frame_index}");
        let panel = panels.get(frame.source.panel_id.as_str()).copied();
        let number = if row.mode == IllustrationMode::Steps {
            format!("{}. ", frame_index + 1)
        } else {
            String::new()
        };
        let mut needles = vec![
            format!("{number}{}", frame.title),
            format!("caption: {}", frame.caption),
        ];
        if let Some(alt) = &frame.alt {
            needles.push(format!("alt: {alt}"));
        }
        if let Some(png) = &frame.png {
            needles.push(image_label(png, row.crop));
        }
        add_excerpt_needles(&mut needles, &frame.source.excerpt);
        check.lines(
            &key,
            &format!("illustration frame {}", frame_index + 1),
            &needles,
        );
        check_source_panel(check, panel, &key, frame_index);
    }
}

fn ledger_card_frames(
    row: &IllustrationRow<FrameSource>,
    row_index: usize,
    check: &mut Verifier<'_>,
    panels: &Panels<'_>,
) {
    for (frame_index, frame) in row.frames.iter().enumerate() {
        let key = format!("illustration:frame:{row_index}:{frame_index}");
        let panel = panels.get(frame.source.panel_id.as_str()).copied();
        let mut needles = vec![
            format!("{}. {}", frame_index + 1, frame.title),
            format!("summary: {}", frame.caption),
        ];
        needles.extend(frame.facts.iter().map(card_fact_line));
        if let Some(alt) = &frame.alt {
            needles.push(format!("alt: {alt}"));
        }
        if let Some(png) = &frame.png {
            needles.push(image_label(png, row.crop));
        }
        add_excerpt_needles(&mut needles, &frame.source.excerpt);
        check.lines(
            &key,
            &format!("illustration card {}", frame_index + 1),
            &needles,
        );
        check_source_panel(check, panel, &key, frame_index);
    }
}

fn add_excerpt_needles(needles: &mut Vec<String>, excerpt: &str) {
    if excerpt.is_empty() {
        needles.push("excerpt: (empty)".to_string());
    } else {
        needles.extend(excerpt.split('\n').map(|line| format!("| {line}")));
    }
}

fn check_source_panel(
    check: &mut Verifier<'_>,
    panel: Option<&archlens_report_model::records::ReportPanel>,
    key: &str,
    frame_index: usize,
) {
    if panel.is_none_or(|p| p.code.is_empty()) {
        check
            .drops
            .push(format!("missing illustration source panel for {key}"));
    }
    check.snippets(
        key,
        &format!("illustration frame {}", frame_index + 1),
        panel,
    );
}
