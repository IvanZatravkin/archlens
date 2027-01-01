mod cards;

use super::Checked;
use crate::check_host::CheckHost;
use crate::checker::Checker;
use crate::checker::keys::Kind;
use archlens_core::js;
use archlens_report_model::doc::{Raw, RawMap, ReportFileError};
use archlens_report_model::records::ResolvedAnchor;
use archlens_report_model::sections::{
    IllustrationFrame, IllustrationMode, IllustrationNote, IllustrationRow, IllustrationRows,
    valid_png_name,
};

pub(in crate::sections) const KEYS: Option<Kind> = Some(Kind::Section {
    captions: &["credit"],
    fields: &["rows"],
    forbidden: None,
});
const ROW: Kind = Kind::Section {
    captions: &["title"],
    fields: &["steps", "compare", "crop", "notes"],
    forbidden: None,
};
const CARD_ROW: Kind = Kind::Section {
    captions: &["title", "note"],
    fields: &["cards", "crop"],
    forbidden: None,
};
const FRAME: Kind = Kind::Section {
    captions: &["title", "alt", "caption"],
    fields: &["png", "anchors"],
    forbidden: None,
};
const ANCHOR: Kind = Kind::Section {
    captions: &[],
    fields: &["file", "lines", "quote", "at"],
    forbidden: None,
};
const NOTE: Kind = Kind::Section {
    captions: &["title", "text"],
    fields: &[],
    forbidden: None,
};

fn text(value: Option<&Raw>) -> Option<String> {
    value
        .and_then(Raw::as_str)
        .filter(|s| !js::js_trim(s).is_empty())
        .map(str::to_owned)
}

fn required(c: &mut Checker<'_>, map: &RawMap, key: &str, what: &str) -> String {
    text(map.get(key)).unwrap_or_else(|| {
        c.failed(what, format!("{key} must be a nonblank string"));
        String::new()
    })
}

fn list<'a>(value: Option<&'a Raw>, c: &mut Checker<'_>, what: &str) -> &'a [Raw] {
    if let Some(items) = value.and_then(Raw::as_list) {
        return &items.items;
    }
    c.failed(what, "expected a list");
    &[]
}

fn crop(value: Option<&Raw>) -> Option<[u32; 4]> {
    let list = value?.as_list()?;
    if list.items.len() != 4 {
        return None;
    }
    let values = list
        .items
        .iter()
        .map(|n| {
            n.as_num()
                .filter(|n| n.is_finite() && *n >= 0.0 && n.fract() == 0.0 && *n <= u32::MAX as f64)
                .map(|n| n as u32)
        })
        .collect::<Option<Vec<_>>>()?;
    let values: [u32; 4] = values.try_into().ok()?;
    (values[2] > 0 && values[3] > 0).then_some(values)
}

pub(in crate::sections) fn check(
    c: &mut Checker<'_>,
    spec: &Raw,
) -> Result<Checked, ReportFileError> {
    let Some(map) = spec.as_map() else {
        c.failed("illustration", "illustration must be a mapping");
        return Ok(None);
    };
    let credit = required(c, map, "credit", "illustration");
    let input = list(map.get("rows"), c, "illustration.rows");
    if input.is_empty() {
        c.failed("illustration", "rows must be a nonempty list");
    }
    let rows = input
        .iter()
        .enumerate()
        .filter_map(|(i, raw)| row(c, raw, &format!("illustration.rows[{}]", i + 1)))
        .collect();
    Ok(Some(IllustrationRows { credit, rows }))
}

fn row(c: &mut Checker<'_>, raw: &Raw, what: &str) -> Option<IllustrationRow<Vec<ResolvedAnchor>>> {
    let Some(map) = raw.as_map() else {
        c.failed(what, "row must be a mapping");
        return None;
    };
    let is_cards = map.contains_key("cards");
    let kind = if is_cards { CARD_ROW } else { ROW };
    c.keys_map(kind, map, what);
    c.captions_of_map(kind, map, Some("head"), what);
    let title = map.get("title").map(|_| required(c, map, "title", what));
    let note = if is_cards && map.contains_key("note") {
        let note = required(c, map, "note", what);
        if note.contains('\n') || note.contains('\r') {
            c.failed(what, "note must be one line");
        }
        Some(note)
    } else {
        None
    };
    let crop = map.get("crop").and_then(|value| {
        let area = crop(Some(value));
        if area.is_none() {
            c.failed(
                what,
                "crop needs four non-negative integers and positive width and height",
            );
        }
        area
    });
    let has_steps = map.contains_key("steps");
    let has_compare = map.contains_key("compare");
    let has_cards = map.contains_key("cards");
    let (mode, key, minimum) = match (has_steps, has_compare, has_cards) {
        (true, false, false) => (IllustrationMode::Steps, "steps", 1),
        (false, true, false) => (IllustrationMode::Compare, "compare", 2),
        (false, false, true) => (IllustrationMode::Cards, "cards", 1),
        _ => {
            c.failed(what, "row needs exactly one of steps, compare or cards");
            return None;
        }
    };
    let input = list(map.get(key), c, &format!("{what}.{key}"));
    if input.len() > 4 {
        let maximum = if mode == IllustrationMode::Cards {
            "Split into two titled rows of at most four cards each."
        } else {
            "Split into two titled rows of at most four pictures each."
        };
        c.failed(what, maximum);
        return None;
    }
    if input.len() < minimum {
        let item = if mode == IllustrationMode::Cards {
            "card(s)"
        } else {
            "picture(s)"
        };
        c.failed(what, format!("{key} requires at least {minimum} {item}"));
    }
    let mut frames = input
        .iter()
        .enumerate()
        .filter_map(|(i, raw)| {
            let label = format!("{what}.{key}[{}]", i + 1);
            match mode {
                IllustrationMode::Cards => cards::card(c, raw, &label),
                IllustrationMode::Steps | IllustrationMode::Compare => frame(c, raw, &label),
            }
        })
        .collect::<Vec<_>>();
    if mode == IllustrationMode::Cards {
        let first_has_art = frames
            .first()
            .is_some_and(|frame| frame.png.is_some() && frame.alt.is_some());
        if frames
            .iter()
            .any(|frame| (frame.png.is_some() && frame.alt.is_some()) != first_has_art)
        {
            c.failed(what, "cards must all have both png and alt, or neither");
        }
        if crop.is_some() && !first_has_art {
            c.failed(what, "crop requires card pictures");
        }
        cards::align_card_facts(&mut frames);
    }
    let mut notes = Vec::new();
    if let Some(value) = map.get("notes") {
        for (i, item) in list(Some(value), c, &format!("notes of {what}"))
            .iter()
            .enumerate()
        {
            let label = format!("note {} of {what}", i + 1);
            let Some(note) = item.as_map() else {
                c.failed(&label, "note must be a mapping");
                continue;
            };
            c.keys_map(NOTE, note, &label);
            c.captions_of_map(NOTE, note, Some("head"), &label);
            notes.push(IllustrationNote {
                title: required(c, note, "title", &label),
                text: required(c, note, "text", &label),
            });
        }
    }
    Some(IllustrationRow {
        mode,
        title,
        note,
        crop,
        frames,
        notes,
    })
}

fn frame(
    c: &mut Checker<'_>,
    raw: &Raw,
    what: &str,
) -> Option<IllustrationFrame<Vec<ResolvedAnchor>>> {
    let Some(map) = raw.as_map() else {
        c.failed(what, "frame must be a mapping");
        return None;
    };
    c.keys_map(FRAME, map, what);
    let title = required(c, map, "title", what);
    let alt = required(c, map, "alt", what);
    let caption = required(c, map, "caption", what);
    let png = required(c, map, "png", what);
    if !valid_png_name(&png) {
        c.failed(
            what,
            format!("png must be a safe .png leaf name, got {png:?}"),
        );
    }
    let source = anchor_sources(c, map, what, FRAME);
    Some(IllustrationFrame {
        title,
        png: Some(png),
        alt: Some(alt),
        caption,
        source,
        facts: Vec::new(),
    })
}

pub(super) fn anchor_sources(
    c: &mut Checker<'_>,
    map: &RawMap,
    what: &str,
    captions: Kind,
) -> Vec<ResolvedAnchor> {
    let anchors = list(map.get("anchors"), c, &format!("{what}.anchors"));
    if anchors.is_empty() {
        c.failed(what, "anchors must be a nonempty list");
    }
    let mut source = Vec::new();
    for (i, anchor) in anchors.iter().enumerate() {
        let label = format!("{what}.anchors[{}]", i + 1);
        if let Some(resolved) = location(c, anchor, &label) {
            c.cover(&resolved);
            if i == 0 {
                c.captions_of_map(captions, map, Some(resolved.side.as_str()), what);
                if resolved.end_line - resolved.line >= 3 {
                    c.failed(&label, "Choose the line that makes this picture (1–3 lines). Put the rest in another anchor.");
                } else if !c
                    .facts
                    .lines(resolved.side, &resolved.file)
                    .and_then(|lines| {
                        lines
                            .get((resolved.line - 1) as usize..resolved.end_line as usize)
                            .map(|range| range.iter().any(|line| !line.trim().is_empty()))
                    })
                    .unwrap_or(false)
                {
                    c.failed(&label, "first anchor must include nonblank source text");
                }
            }
            source.push(resolved);
        }
    }
    source
}

fn location(c: &mut Checker<'_>, value: &Raw, what: &str) -> Option<ResolvedAnchor> {
    let Some(map) = value.as_map() else {
        c.failed(what, "anchor must be a mapping");
        return None;
    };
    c.keys_map(ANCHOR, map, what);
    if map
        .iter()
        .any(|(key, _)| !matches!(key, "file" | "lines" | "quote" | "at"))
    {
        return None;
    }
    required(c, map, "file", what);
    if map.contains_key("quote") {
        required(c, map, "quote", what);
    }
    if matches!(map.get("at"), Some(Raw::Null)) {
        c.failed(what, "at must be base or head");
        return None;
    }
    if !matches!(map.get("lines"), Some(Raw::Num(_) | Raw::Str(_))) {
        c.failed(what, "lines must be an inclusive N or N-M range");
        return None;
    }
    c.resolve_anchor(Some(value), what)
}
