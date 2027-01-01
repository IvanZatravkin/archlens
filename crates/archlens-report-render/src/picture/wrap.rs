use archlens_core::js::{js_trim, js_trim_end, utf16_len, utf16_slice};

use archlens_report_model::geometry::PictureFont;

use super::geometry::{TextClass, TextLine, picture_font};

/// Line height in font sizes.
pub(super) const LINE: f64 = 1.5;

/// Character advance in em, generous for the widest common UI sans (DejaVu Sans), so an estimate
/// is never narrower than the rendered text.
/// The width classes of a character in em. The first class a text matches is its class.
pub(super) const EM_CLASSES: [f64; 6] = [1.0, 0.92, 0.76, 0.34, 0.45, 0.64];

pub(super) fn em_class(ch: char) -> usize {
    match ch {
        'M' | 'W' | '@' | '%' => 0,
        'm' | 'w' => 1,
        'A'..='Z' => 2,
        'i' | 'j' | 'l' | '.' | ',' | ':' | ';' | '\'' | '!' | '|' => 3,
        ' ' | 'f' | 'r' | 't' | '(' | ')' | '[' | ']' | '-' | '/' => 4,
        _ => 5,
    }
}

/// The width of one measured unit: a character, or a whole item of a list.
pub(super) fn em(unit: impl Iterator<Item = char>, bold: bool) -> f64 {
    let w = EM_CLASSES[unit.map(em_class).min().unwrap_or(5)];
    if bold { w * 1.1 } else { w }
}

pub(super) fn advance_font(font: PictureFont, value: &str) -> f64 {
    let ems = if font.mono {
        utf16_len(value) as f64 * 0.61
    } else {
        value
            .chars()
            .fold(0.0, |n, ch| n + em(std::iter::once(ch), font.weight >= 600))
    };
    (ems * f64::from(font.size)).ceil()
}

// @topic svg-diagram-drawing
/// The width the layout assumes for `value`.
pub fn advance(cls: TextClass, value: &str) -> f64 {
    advance_font(picture_font(cls), value)
}

pub(super) fn split_word_chars_no_orphan(word: &str, cls: TextClass, width: f64) -> Vec<String> {
    let mut chunks: Vec<String> = Vec::new();
    let mut cur = String::new();
    for ch in word.chars() {
        let mut longer = cur.clone();
        longer.push(ch);
        if !cur.is_empty() && advance(cls, &longer) > width {
            chunks.push(std::mem::take(&mut cur));
        }
        cur.push(ch);
    }
    if !cur.is_empty() {
        chunks.push(cur);
    }
    if let [.., prev, last] = chunks.as_mut_slice() {
        let (prev_len, last_len) = (utf16_len(prev), utf16_len(last));
        if last_len <= 2 && prev_len >= 5 {
            let shift = (3 - last_len).min(prev_len - 4);
            let at = (prev_len - shift) as isize;
            let joined = utf16_slice(prev, at, None) + last;
            if shift > 0 && advance(cls, &joined) <= width {
                *prev = utf16_slice(prev, 0, Some(at));
                *last = joined;
            }
        }
    }
    chunks
}

/// `/^(?:\s+|\s*(?:\(\)|\[\]|[)\].,;:]+)+\s*)$/`
pub(super) fn is_trailing_punct(part: &str) -> bool {
    let mut rest = js_trim(part);
    if rest.is_empty() {
        return !part.is_empty();
    }
    while !rest.is_empty() {
        rest = match rest
            .strip_prefix("()")
            .or_else(|| rest.strip_prefix("[]"))
            .or_else(|| rest.strip_prefix([')', ']', '.', ',', ';', ':']))
        {
            Some(tail) => tail,
            None => return false,
        };
    }
    true
}

/// Splits `value` before every character index for which `cut(before, after)` holds.
pub(super) fn split_between(value: &str, cut: impl Fn(&str, &str) -> bool) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut start = 0;
    for (at, _) in value.char_indices().skip(1) {
        if cut(&value[..at], &value[at..]) {
            parts.push(&value[start..at]);
            start = at;
        }
    }
    parts.push(&value[start..]);
    parts
}

/// Splits on natural delimiters while keeping trailing punctuation attached to the preceding token.
pub(super) fn wrap_tokens(value: &str) -> Vec<String> {
    let mut tokens: Vec<String> = Vec::new();
    let parts = split_between(value, |before, _| {
        before.ends_with([' ', '(', ',', '/', '_'])
            || before.ends_with("::")
            || before.ends_with("->")
    });
    for part in parts {
        if part.is_empty() {
            continue;
        }
        match tokens.last_mut() {
            Some(last) if is_trailing_punct(part) => last.push_str(part),
            _ => tokens.push(part.to_string()),
        }
    }
    tokens
}

/// Whether the first `units` UTF-16 units of `chars` exist and hold no dot.
pub(super) fn dot_free(chars: impl Iterator<Item = char>, units: usize) -> bool {
    let mut seen = 0;
    for ch in chars {
        if ch == '.' {
            return false;
        }
        seen += ch.len_utf16();
        if seen >= units {
            return true;
        }
    }
    false
}

/// A camelCase hump, or a dot with at least three non-dots before it and four after it.
pub(super) fn sub_word_cut(before: &str, after: &str) -> bool {
    let mut back = before.chars().rev();
    let prev = back.next();
    let hump = prev.is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && after.starts_with(|c: char| c.is_ascii_uppercase());
    hump || (prev == Some('.') && dot_free(back, 3) && dot_free(after.chars(), 4))
}

// @topic svg-diagram-drawing
/// Greedy wrap on natural token boundaries (space, `(`, `,`, `/`, `_`, `::`, `->`, camelCase);
/// avoids tiny orphans.
pub fn wrap(value: &str, cls: TextClass, width: f64) -> Vec<String> {
    let fits = |text: &str| advance(cls, js_trim_end(text)) <= width;
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    let flush = |out: &mut Vec<String>, cur: &str| {
        if !js_trim(cur).is_empty() {
            out.push(js_trim_end(cur).to_string());
        }
    };
    for word in wrap_tokens(value) {
        let joined = format!("{cur}{word}");
        if fits(&joined) {
            cur = joined;
            continue;
        }
        flush(&mut out, &cur);
        if fits(&word) {
            cur = word;
            continue;
        }
        cur.clear();
        for sub in split_between(&word, sub_word_cut) {
            let joined = format!("{cur}{sub}");
            if fits(&joined) {
                cur = joined;
                continue;
            }
            flush(&mut out, &cur);
            if fits(sub) {
                cur = sub.to_string();
                continue;
            }
            let mut parts = split_word_chars_no_orphan(sub, cls, width);
            cur = parts.pop().unwrap_or_default();
            out.append(&mut parts);
        }
    }
    flush(&mut out, &cur);
    if out.is_empty() {
        out.push(String::new());
    }
    out
}

pub(super) type TextBlock = (TextClass, String, f64);

/// Stacks wrapped blocks top-down from `y`, returning lines and the height used.
pub(super) fn stack(blocks: &[TextBlock], x: f64, y: f64) -> (Vec<TextLine>, f64) {
    let mut lines = Vec::new();
    let mut at = y;
    for (cls, value, width) in blocks {
        let size = f64::from(picture_font(*cls).size);
        for text in wrap(value, *cls, *width) {
            let w = advance(*cls, &text);
            lines.push(TextLine {
                text,
                cls: *cls,
                x,
                y: at + size,
                w,
                proof_for: None,
            });
            at += size * LINE;
        }
    }
    (lines, at - y)
}
