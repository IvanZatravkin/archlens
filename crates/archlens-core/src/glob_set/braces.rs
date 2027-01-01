//! Brace expansion, following the brace-expansion (MIT, Julian Gruber and Isaac Z. Schlueter)
//! and balanced-match (MIT, Julian Gruber) packages that minimatch calls.

use std::cell::Cell;
use std::sync::LazyLock;

use regex::Regex;

use crate::js::{number_to_string, utf16_len};

/// The package's bounds on the number of results and on their total length.
const MAX_EXPANSIONS: usize = 100_000;
const MAX_EXPANDED_LENGTH: usize = 4_000_000;

/// Stand-ins for `\\`, `\{`, `\}`, `\,` and `\.`: noncharacters, which no path holds.
const ESCAPES: [(&str, char, &str); 5] = [
    (r"\\", '\u{fdd0}', "\\"),
    (r"\{", '\u{fdd1}', "{"),
    (r"\}", '\u{fdd2}', "}"),
    (r"\,", '\u{fdd3}', ","),
    (r"\.", '\u{fdd4}', "."),
];

/// The package's bounds on nesting depth and on rewrites of one string. Beyond either it leaves the
/// rest as written, so the pattern selects other paths than it says.
const MAX_DEPTH: usize = 1_000;
const MAX_REWRITES: usize = 1_000;

pub(super) const TOO_COMPLEX: &str = "its braces are nested more than 1000 deep or need more than 1000 \
                           rewrites, where expansion stops early; simplify the braces";

struct Bounds {
    depth: usize,
    rewrites: usize,
    /// Set where a bound leaves text as written that would otherwise expand.
    hit: Cell<bool>,
}

impl Bounds {
    fn new(depth: usize, rewrites: usize) -> Self {
        Bounds {
            depth,
            rewrites,
            hit: Cell::new(false),
        }
    }

    /// Takes note of text that a bound leaves as written.
    fn leave(&self, text: &str) {
        if !self.hit.get() && expands(text) {
            self.hit.set(true);
        }
    }
}

/// Refuses a pattern that the package would not expand fully.
pub(super) fn brace_expand(pattern: &str) -> Result<Vec<String>, &'static str> {
    static BRACES: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\{[^{\n\r\x{2028}\x{2029}]*\}").expect("static regex"));
    if !BRACES.is_match(pattern) {
        return Ok(vec![pattern.to_string()]);
    }
    let mut text = match pattern.strip_prefix("{}") {
        Some(rest) => format!(r"\{{\}}{rest}"),
        None => pattern.to_string(),
    };
    for (written, stand_in, _) in ESCAPES {
        text = text.replace(written, &stand_in.to_string());
    }
    let package = Bounds::new(MAX_DEPTH, MAX_REWRITES);
    let mut expanded = expand(&text, true, 0, &package);
    if package.hit.get() {
        return Err(TOO_COMPLEX);
    }
    for value in &mut expanded {
        for (_, stand_in, meant) in ESCAPES {
            *value = value.replace(stand_in, meant);
        }
    }
    Ok(expanded)
}

struct Balanced<'a> {
    pre: &'a str,
    body: &'a str,
    post: &'a str,
}

/// The first balanced `{…}` pair, as `balanced-match` finds it.
fn balanced(text: &str) -> Option<Balanced<'_>> {
    let find =
        |c: char, from: usize| -> Option<usize> { text.get(from..)?.find(c).map(|i| i + from) };
    let mut open = find('{', 0);
    let mut close = find('}', open.map_or(0, |i| i + 1)).filter(|&i| i > 0);
    let mut at = open?;
    close?;
    let mut begins = Vec::new();
    let (mut left, mut right) = (text.len(), None);
    let mut result = None;
    loop {
        if Some(at) == open {
            begins.push(at);
            open = find('{', at + 1);
        } else if begins.len() == 1 {
            result = begins.pop().zip(close);
        } else {
            if let Some(begin) = begins.pop()
                && begin < left
            {
                left = begin;
                right = close;
            }
            close = find('}', at + 1);
        }
        let next = match (open, close) {
            (Some(o), Some(c)) if o < c => Some(o),
            _ => close,
        };
        match next {
            Some(next) if result.is_none() => at = next,
            _ => break,
        }
    }
    if !begins.is_empty() && right.is_some() {
        result = right.map(|right| (left, right));
    }
    result.map(|(start, end)| Balanced {
        pre: &text[..start],
        body: &text[start + 1..end],
        post: &text[end + 1..],
    })
}

/// `text.split(',')`, keeping nested brace groups whole.
fn comma_parts(mut text: &str) -> Vec<String> {
    let mut parts: Vec<String> = Vec::new();
    let mut carry = String::new();
    loop {
        let found = balanced(text);
        let head = found.as_ref().map_or(text, |m| m.pre);
        let mut split: Vec<String> = head.split(',').map(str::to_string).collect();
        split[0] = carry + &split[0];
        let Some(m) = found else {
            parts.append(&mut split);
            return parts;
        };
        if let Some(last) = split.last_mut() {
            *last = format!("{last}{{{}}}", m.body);
        }
        if m.post.is_empty() {
            parts.append(&mut split);
            return parts;
        }
        carry = split.pop().unwrap_or_default();
        parts.append(&mut split);
        text = m.post;
    }
}

/// Every `acc + pre + value`, within the bounds.
fn combine(acc: &[String], pre: &str, values: &[String], drop_empty: bool) -> Vec<String> {
    let mut out = Vec::new();
    let mut length = 0;
    for head in acc {
        for value in values {
            if out.len() >= MAX_EXPANSIONS {
                return out;
            }
            let expansion = format!("{head}{pre}{value}");
            if drop_empty && expansion.is_empty() {
                continue;
            }
            length += utf16_len(&expansion);
            if length > MAX_EXPANDED_LENGTH {
                return out;
            }
            out.push(expansion);
        }
    }
    out
}

/// bash expands `{a},b}`: the first `}` of a group without a comma or sequence is then literal. The text with that
/// brace set aside, if the group reads so.
fn reopened(m: &Balanced<'_>) -> Option<String> {
    static REOPENS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r",(?:[^,\n\r\x{2028}\x{2029}][^\n\r\x{2028}\x{2029}]*)?\}")
            .expect("static regex")
    });
    REOPENS
        .is_match(m.post)
        .then(|| format!("{}{{{}{}{}", m.pre, m.body, ESCAPES[2].1, m.post))
}

/// Whether expansion without bounds would change `text`, walked as `expand` walks it but listing no value.
fn expands(text: &str) -> bool {
    // The parts that one-part groups hold, still to be looked at.
    let mut left = vec![text.to_string()];
    while let Some(mut text) = left.pop() {
        while let Some(m) = balanced(&text) {
            if m.pre.ends_with('$') {
                text = m.post.to_string();
            } else if is_sequence(m.body) {
                return true;
            } else if !m.body.contains(',') {
                let Some(reopened) = reopened(&m) else { break };
                text = reopened;
            } else {
                let mut parts = comma_parts(m.body);
                if parts.len() > 1 {
                    return true;
                }
                left.append(&mut parts);
                text = m.post.to_string();
            }
        }
    }
    false
}

fn is_sequence(body: &str) -> bool {
    static NUMBERS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^-?[0-9]+\.\.-?[0-9]+(?:\.\.-?[0-9]+)?$").expect("static regex")
    });
    static LETTERS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^[a-zA-Z]\.\.[a-zA-Z](?:\.\.-?[0-9]+)?$").expect("static regex")
    });
    LETTERS.is_match(body) || NUMBERS.is_match(body)
}

/// `x..y` or `x..y..step`, of integers or of single letters.
fn sequence(body: &str) -> Option<Vec<String>> {
    if !is_sequence(body) {
        return None;
    }
    // A sequence of letters starts with one, a sequence of numbers never does.
    let letters = body.starts_with(|c: char| c.is_ascii_alphabetic());
    let ends: Vec<&str> = body.split("..").collect();
    let number = |s: &str| {
        s.parse::<f64>()
            .unwrap_or_else(|_| s.chars().next().map_or(0.0, |c| f64::from(u32::from(c))))
    };
    let (x, y) = (number(ends[0]), number(ends[1]));
    let width = ends[0].len().max(ends[1].len());
    let mut step = ends.get(2).map_or(1.0, |s| number(s).abs().max(1.0));
    if y < x {
        step = -step;
    }
    let padded = ends.iter().any(|s| {
        let digits = s.strip_prefix('-').unwrap_or(s).as_bytes();
        matches!(digits, [b'0', d, ..] if d.is_ascii_digit())
    });
    let mut values = Vec::new();
    let (mut i, mut length) = (x, 0);
    while (if y < x { i >= y } else { i <= y }) && values.len() < MAX_EXPANSIONS {
        let value = if letters {
            char::from_u32(i as u32)
                .filter(|&c| c != '\\')
                .map(String::from)
                .unwrap_or_default()
        } else {
            let text = number_to_string(i);
            let zeros = "0".repeat(if padded {
                width.saturating_sub(text.len())
            } else {
                0
            });
            match text.strip_prefix('-') {
                Some(rest) if !zeros.is_empty() => format!("-{zeros}{rest}"),
                _ => format!("{zeros}{text}"),
            }
        };
        length += value.len();
        if length > MAX_EXPANDED_LENGTH {
            break;
        }
        values.push(value);
        i += step;
    }
    Some(values)
}

fn expand(text: &str, top: bool, depth: usize, bounds: &Bounds) -> Vec<String> {
    if depth > bounds.depth {
        bounds.leave(text);
        return vec![text.to_string()];
    }
    let mut text = text.to_string();
    let mut top = top;
    let mut acc = vec![String::new()];
    let mut rewrites = 0;
    let (mut drop_empty, mut first_group) = (false, true);
    loop {
        let Some(m) = balanced(&text) else {
            return combine(&acc, &text, &[String::new()], drop_empty);
        };
        let last = m.post.is_empty();
        if m.pre.ends_with('$') {
            let kept = format!("{}{{{}}}", m.pre, m.body);
            acc = combine(&acc, &kept, &[String::new()], drop_empty && last);
            first_group = false;
            if last {
                return acc;
            }
            text = m.post.to_string();
            continue;
        }
        let values = sequence(m.body);
        if values.is_none() && !m.body.contains(',') {
            // bash expands `{a},b}`: the first `}` is then literal.
            if let Some(reopened) = reopened(&m) {
                if rewrites >= bounds.rewrites {
                    bounds.leave(&text);
                    return combine(&acc, &text, &[String::new()], drop_empty);
                }
                rewrites += 1;
                text = reopened;
                top = true;
                continue;
            }
            return combine(&acc, &text, &[String::new()], drop_empty);
        }
        if first_group {
            drop_empty = top && values.is_none();
            first_group = false;
        }
        let values = match values {
            Some(values) => values,
            None => {
                let mut parts = comma_parts(m.body);
                if let [only] = parts.as_slice() {
                    // `x{{a,b}}y` is `x{a}y x{b}y`.
                    parts = expand(only, false, depth + 1, bounds)
                        .into_iter()
                        .map(|p| format!("{{{p}}}"))
                        .collect();
                    if let [only] = parts.as_slice() {
                        let kept = format!("{}{only}", m.pre);
                        acc = combine(&acc, &kept, &[String::new()], drop_empty && last);
                        if last {
                            return acc;
                        }
                        text = m.post.to_string();
                        continue;
                    }
                }
                let drops =
                    drop_empty && last && m.pre.is_empty() && acc.iter().all(String::is_empty);
                let mut values = Vec::new();
                let mut length = 0;
                'parts: for part in &parts {
                    for value in expand(part, false, depth + 1, bounds) {
                        if drops && value.is_empty() {
                            continue;
                        }
                        length += utf16_len(&value);
                        if values.len() >= MAX_EXPANSIONS || length > MAX_EXPANDED_LENGTH {
                            break 'parts;
                        }
                        values.push(value);
                    }
                }
                values
            }
        };
        acc = combine(&acc, m.pre, &values, drop_empty && last);
        if last {
            return acc;
        }
        text = m.post.to_string();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// With small bounds, over every short pattern of these pieces: a bound counts exactly where the bounded
    /// expansion differs from the unbounded one.
    #[test]
    fn a_bound_counts_exactly_where_it_changes_the_expansion() {
        let pieces = ["{", "}", ",", "a", "1..2", "$"];
        let restored = |values: Vec<String>| -> Vec<String> {
            values
                .iter()
                .map(|value| value.replace(ESCAPES[2].1, ESCAPES[2].2))
                .collect()
        };
        let mut patterns = vec![String::new()];
        let [mut counted, mut literal] = [0, 0];
        for _ in 0..7 {
            patterns = patterns
                .iter()
                .flat_map(|head| pieces.iter().map(move |piece| format!("{head}{piece}")))
                .collect();
            for pattern in &patterns {
                for (depth, rewrites) in [(0, 0), (1, 1)] {
                    let bounds = Bounds::new(depth, rewrites);
                    let bounded = restored(expand(pattern, true, 0, &bounds));
                    let unbounded = Bounds::new(usize::MAX, usize::MAX);
                    let full = restored(expand(pattern, true, 0, &unbounded));
                    assert_eq!(
                        bounds.hit.get(),
                        bounded != full,
                        "{pattern} {depth} {rewrites}"
                    );
                    counted += usize::from(bounds.hit.get());
                    literal += usize::from(
                        !bounds.hit.get() && depth == 0 && bounded == [pattern.as_str()],
                    );
                }
            }
        }
        assert!(counted > 1_000 && literal > 1_000, "{counted} {literal}");
    }
}
