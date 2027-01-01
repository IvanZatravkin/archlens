//! Mirrors `src/pictures/verify.ts`.
//!
//! The checks read numbers back out of the SVG, the text and the cards, so that what was written is
//! compared with the facts. Numbers are compared as doubles and printed as JavaScript prints them.

use crate::model::{CardBundle, PictureSidecar, SidecarMark};
use archlens_core::js::{js_cmp, js_trim_end, math_round, number_to_string, to_number};
use regex::{Captures, Regex};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

pub const MAX_PICTURE_SIDE_PX: f64 = 2000.0;
pub const MIN_TEXT_SIZE_PX: f64 = 13.0;
pub const MIN_MARK_SIZE_PX: f64 = 6.0;
pub const MAX_CALLOUTS: usize = 15;
const FOLDER_LABEL_ROLES: [&str; 4] = ["row-label", "col-label", "callout-label", "tile-label"];

// @topic picture-verification
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PngSize {
    pub width: u32,
    pub height: u32,
}

/// The characters JavaScript's `\s` matches, which differ from the regex crate's `\s`.
pub(crate) const SPACE: &str = r"\t\n\x0B\x0C\r \u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}";

/// Compiles a pattern written with `{s}` for `\s`, `{w}` for `\S+` and `{d}` for `\d+`.
pub(crate) fn pattern(source: &str) -> Regex {
    let source = source
        .replace("{s}", &format!("[{SPACE}]"))
        .replace("{w}", &format!("[^{SPACE}]+"))
        .replace("{d}", "[0-9]+");
    Regex::new(&source).expect("constant pattern")
}

macro_rules! expect_picture {
    ($cond:expr, $($msg:tt)+) => {{
        let ok: bool = $cond;
        if !ok {
            return Err($crate::verify::failed(format!($($msg)+)));
        }
    }};
}

pub(crate) use expect_picture as expect;

pub(crate) fn failed(msg: String) -> String {
    format!("Picture verification failed: {msg}")
}

/// What JavaScript throws when damaged facts name a row the other side does not have.
pub(crate) fn undefined_read(property: &str) -> String {
    format!("Cannot read properties of undefined (reading '{property}')")
}

pub(crate) fn num(x: f64) -> String {
    number_to_string(x)
}

pub(crate) fn dash_or(value: Option<f64>) -> String {
    value.map_or_else(|| "-".to_string(), num)
}

fn unescape_xml(s: &str) -> String {
    s.replace("&quot;", "\"")
        .replace("&gt;", ">")
        .replace("&lt;", "<")
        .replace("&amp;", "&")
}

pub(crate) fn group<'t>(captures: &Captures<'t>, i: usize) -> &'t str {
    captures.get(i).map_or("", |m| m.as_str())
}

pub(crate) fn group_num(captures: &Captures<'_>, i: usize) -> f64 {
    to_number(group(captures, i))
}

pub(crate) fn text_lines(text: &str) -> Vec<&str> {
    js_trim_end(text).split('\n').collect()
}

fn same_sorted(mut a: Vec<String>, mut b: Vec<String>) -> bool {
    a.sort_by(|x, y| js_cmp(x, y));
    b.sort_by(|x, y| js_cmp(x, y));
    a.join("\n") == b.join("\n")
}

pub(crate) fn sorted_labels<'a>(labels: impl IntoIterator<Item = &'a str>) -> Vec<&'a str> {
    let mut out: Vec<&str> = labels.into_iter().collect();
    out.sort_by(|a, b| js_cmp(a, b));
    out
}

/// The cards index and the card names must list exactly `labels`, the index in that order.
pub(crate) fn verify_card_set(
    cards: &CardBundle,
    labels: &[&str],
    prefix: &str,
) -> Result<(), String> {
    let lines = text_lines(&cards.index);
    let rows_match = lines.len() == labels.len() + 1
        && lines[1..].iter().zip(labels).all(|(line, label)| {
            line.split('\t')
                .eq([format!("cards/{label}.txt").as_str(), *label])
        });
    expect!(
        lines[0].starts_with("# ") && rows_match,
        "{prefix} cards INDEX mismatch"
    );
    expect!(
        sorted_labels(cards.cards.keys().map(String::as_str))
            == sorted_labels(labels.iter().copied()),
        "{prefix} cards folder set mismatch"
    );
    Ok(())
}

pub(crate) fn card_lines<'a>(cards: &'a CardBundle, label: &str) -> Vec<&'a str> {
    cards
        .cards
        .get(label)
        .map_or_else(|| vec![""], |card| text_lines(card))
}

/// The labels of one role, ordered by where they are drawn.
pub(crate) fn role_labels<'a>(sidecar: &'a PictureSidecar, role: &str, by_x: bool) -> Vec<&'a str> {
    let mut texts: Vec<_> = sidecar.texts.iter().filter(|t| t.role == role).collect();
    texts.sort_by(|a, b| {
        let (a, b) = if by_x { (a.x, b.x) } else { (a.y, b.y) };
        a.partial_cmp(&b).unwrap_or(Ordering::Equal)
    });
    texts.iter().map(|t| t.text.as_str()).collect()
}

pub(crate) fn legend_text(sidecar: &PictureSidecar) -> String {
    let parts: Vec<&str> = sidecar
        .texts
        .iter()
        .filter(|t| t.role == "legend")
        .map(|t| t.text.as_str())
        .collect();
    parts.join(" ")
}

// @topic picture-verification
pub fn read_png_dimensions(png: &[u8]) -> Result<PngSize, String> {
    expect!(png.len() >= 24, "PNG buffer too short");
    expect!(
        png.starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        "Invalid PNG signature"
    );
    let ihdr: String = png[12..16].iter().map(|&b| char::from(b)).collect();
    expect!(ihdr == "IHDR", "Expected IHDR chunk, got {ihdr}");
    let be = |at: usize| u32::from_be_bytes([png[at], png[at + 1], png[at + 2], png[at + 3]]);
    Ok(PngSize {
        width: be(16),
        height: be(20),
    })
}

// @topic picture-verification
pub fn verify_picture_sidecar(
    svg: &str,
    sidecar: &PictureSidecar,
    png_size: Option<PngSize>,
    allowed_folder_labels: Option<&[String]>,
) -> Result<(), String> {
    static TEXT: LazyLock<Regex> = LazyLock::new(|| {
        pattern(r#"<text{s}+x="([^"]+)"{s}+y="([^"]+)"{s}+font-size="({d})"[^>]*>([^<]*)</text>"#)
    });
    static RECT: LazyLock<Regex> = LazyLock::new(|| {
        pattern(
            r#"<rect{s}+x="([^"]+)"{s}+y="([^"]+)"{s}+width="([^"]+)"{s}+height="([^"]+)"[^>]*fill="([^"]+)"{s}+stroke="([^"]+)"{s}+stroke-width="[^"]+"(?:{s}+data-(mark|submark)="([^"]+)")?/>"#,
        )
    });

    let (width, height) = (sidecar.width, sidecar.height);
    expect!(
        width > 0.0
            && height > 0.0
            && width <= MAX_PICTURE_SIDE_PX
            && height <= MAX_PICTURE_SIDE_PX,
        "Sidecar dimensions {}x{} exceed {MAX_PICTURE_SIDE_PX}px limit",
        num(width),
        num(height)
    );
    if let Some(png) = png_size {
        expect!(
            f64::from(png.width) == width && f64::from(png.height) == height,
            "PNG dimensions {}x{} != sidecar {}x{}",
            png.width,
            png.height,
            num(width),
            num(height)
        );
    }

    let svg_texts = TEXT
        .captures_iter(svg)
        .map(|c| {
            format!(
                "{}\t{}\t{}\t{}",
                unescape_xml(group(&c, 4)),
                num(group_num(&c, 1)),
                num(group_num(&c, 2)),
                num(group_num(&c, 3))
            )
        })
        .collect();
    let side_texts = sidecar
        .texts
        .iter()
        .map(|t| format!("{}\t{}\t{}\t{}", t.text, num(t.x), num(t.y), num(t.size)))
        .collect();
    expect!(
        same_sorted(svg_texts, side_texts),
        "SVG <text> elements do not match sidecar texts"
    );

    let mut svg_marks = Vec::new();
    let mut svg_submarks = Vec::new();
    for c in RECT.captures_iter(svg) {
        let row = || {
            format!(
                "{}\t{}\t{}\t{}\t{}\t{}",
                group(&c, 8),
                num(group_num(&c, 1)),
                num(group_num(&c, 2)),
                num(group_num(&c, 3)),
                num(group_num(&c, 4)),
                group(&c, 5)
            )
        };
        match group(&c, 7) {
            "mark" => svg_marks.push(format!("{}\t{}", row(), group(&c, 6))),
            "submark" => svg_submarks.push(row()),
            _ => {}
        }
    }
    let side_row = |m: &SidecarMark| {
        let [x, y, w, h] = m.r#box.map(num);
        format!("{}\t{x}\t{y}\t{w}\t{h}\t{}", m.kind, m.fill)
    };
    let side_marks = sidecar
        .marks
        .iter()
        .map(|m| format!("{}\t{}", side_row(m), m.stroke))
        .collect();
    let side_submarks = sidecar.submarks.iter().map(side_row).collect();
    expect!(
        same_sorted(svg_marks, side_marks),
        "SVG data-mark rects do not match sidecar marks"
    );
    expect!(
        same_sorted(svg_submarks, side_submarks),
        "SVG data-submark rects do not match sidecar submarks"
    );

    verify_sidecar_label_and_mark_constraints(sidecar, width, height, allowed_folder_labels)?;
    Ok(())
}

fn verify_sidecar_label_and_mark_constraints(
    sidecar: &PictureSidecar,
    width: f64,
    height: f64,
    allowed_folder_labels: Option<&[String]>,
) -> Result<(), String> {
    let folder_labels: HashSet<&str> = match allowed_folder_labels {
        Some(labels) => labels.iter().map(String::as_str).collect(),
        None => sidecar.rows.iter().map(|r| r.label.as_str()).collect(),
    };
    for t in &sidecar.texts {
        let folder_label = FOLDER_LABEL_ROLES.contains(&t.role.as_str())
            && folder_labels.contains(t.text.as_str());
        expect!(
            folder_label || !t.text.bytes().any(|b| b.is_ascii_digit()),
            "Digits are forbidden on drawn labels: \"{}\"",
            t.text
        );
        expect!(
            t.size >= MIN_TEXT_SIZE_PX,
            "Text \"{}\" size {}px < {MIN_TEXT_SIZE_PX}px",
            t.text,
            num(t.size)
        );
        let [x1, y1, x2, y2] = t.r#box;
        expect!(
            x1 >= 0.0 && y1 >= 0.0 && x2 <= width && y2 <= height,
            "Text \"{}\" box [{}] out of bounds {}x{}",
            t.text,
            t.r#box.map(num).join(", "),
            num(width),
            num(height)
        );
    }

    for (i, a) in sidecar.texts.iter().enumerate() {
        let p = a.r#box;
        for b in &sidecar.texts[i + 1..] {
            let q = b.r#box;
            expect!(
                p[2] <= q[0] || q[2] <= p[0] || p[3] <= q[1] || q[3] <= p[1],
                "Text overlap between \"{}\" and \"{}\"",
                a.text,
                b.text
            );
        }
    }

    // Adding 0.0 folds -0 into 0, which a JavaScript Set treats as one value.
    let legend_ys: HashSet<u64> = sidecar
        .texts
        .iter()
        .filter(|t| t.role == "legend")
        .map(|t| (t.y + 0.0).to_bits())
        .collect();
    expect!(
        legend_ys.len() == 1,
        "Legend must sit on 1 line, got {}",
        legend_ys.len()
    );

    let callouts = sidecar
        .texts
        .iter()
        .filter(|t| t.role == "callout-label" || t.role == "tile-label")
        .count();
    expect!(
        callouts <= MAX_CALLOUTS,
        "Callout count {callouts} > {MAX_CALLOUTS}"
    );

    for m in &sidecar.marks {
        expect!(
            m.r#box[2] >= MIN_MARK_SIZE_PX && m.r#box[3] >= MIN_MARK_SIZE_PX,
            "Mark {} ({}/{}) size {}x{} < {MIN_MARK_SIZE_PX}px",
            m.kind,
            m.folder.as_deref().unwrap_or(""),
            m.track.as_deref().unwrap_or(""),
            num(m.r#box[2]),
            num(m.r#box[3])
        );
    }
    Ok(())
}

/// The value each bar stands for, keyed by row label and track.
pub(crate) fn recover_bar_values(
    sc: &PictureSidecar,
) -> Result<HashMap<(&str, &str), f64>, String> {
    let tracks: HashMap<&str, _> = sc.tracks.iter().map(|t| (t.key.as_str(), t)).collect();
    let mut bars = HashMap::new();
    for m in &sc.marks {
        let [_, by, mw, mh] = m.r#box;
        let cy = by + mh / 2.0;
        let row = sc.rows.iter().find(|r| r.y[0] < cy && cy < r.y[0] + r.y[1]);
        let (Some(row), Some(track)) = (row, m.track.as_deref().filter(|t| !t.is_empty())) else {
            let json = serde_json::to_string(m).map_err(|e| e.to_string())?;
            return Err(failed(format!("Mark missing row or track: {json}")));
        };
        let Some(meta) = tracks.get(track) else {
            return Err(failed(format!("Unknown track {track}")));
        };
        let frac = mw / meta.width;
        let ratio = if meta.scale == "sqrt" {
            frac * frac
        } else {
            frac
        };
        bars.insert((row.label.as_str(), track), math_round(ratio * meta.max));
    }
    Ok(bars)
}

/// Each bar of a row must show the value the facts and the row's card both give. A track the facts
/// do not know has no value, so it never matches.
pub(crate) fn verify_bars<'a>(
    bars: &HashMap<(&str, &str), f64>,
    label: &str,
    values: impl IntoIterator<Item = (&'a str, Option<f64>, Option<f64>)>,
    prefix: &str,
) -> Result<(), String> {
    for (key, fact, card) in values {
        let bar = bars.get(&(label, key)).copied().unwrap_or(0.0);
        expect!(
            fact == Some(bar) && card == Some(bar),
            "{prefix} card-to-picture parity mismatch on {label}.{key}: bar={}, card={}",
            num(bar),
            card.map_or_else(|| "undefined".to_string(), num)
        );
    }
    Ok(())
}

/// The header, route and folder rows of a runtime text, which holds no other kind of row.
pub(crate) struct RuntimeRows<'a> {
    pub(crate) headers: Vec<&'a str>,
    pub(crate) routes: Vec<&'a str>,
    pub(crate) folders: Vec<&'a str>,
    pub(crate) total: usize,
}

pub(crate) fn runtime_rows(text: &str) -> RuntimeRows<'_> {
    let lines = text_lines(text);
    let starting = |prefix: &str| -> Vec<&str> {
        lines
            .iter()
            .copied()
            .filter(|l| l.starts_with(prefix))
            .collect()
    };
    RuntimeRows {
        headers: starting("# "),
        routes: starting("route\t"),
        folders: starting("folder\t"),
        total: lines.len(),
    }
}

#[cfg(test)]
mod before_m13_tests;
