use std::sync::LazyLock;

use regex::Regex;

use archlens_report_model::text_scan::{
    Skip, at, pattern, run_end, skip_literal_or_comment, skip_space_and_comments, starts_with,
    string, trim, units,
};

// @topic report-claim-checking
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SignatureArity {
    pub min: u32,
    /// `u32::MAX` stands for the `Infinity` of a rest parameter.
    pub max: u32,
}

pub(crate) fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '$'
}

pub(crate) fn is_word_start(c: char) -> bool {
    c.is_ascii_alphabetic() || c == '_' || c == '$'
}

/// The index after the `close` matching the `open` at `start`, if there is one.
pub(crate) fn skip_balanced(
    text: &[u16],
    start: usize,
    open: char,
    close: char,
    skip: Skip,
) -> Option<usize> {
    if at(text, start) != Some(open) {
        return Some(start);
    }
    let mut depth = 1;
    let mut i = start + 1;
    while i < text.len() && depth > 0 {
        let after = skip(text, i);
        if after > i {
            i = after;
            continue;
        }
        let c = at(text, i);
        if c == Some(open) {
            depth += 1;
        } else if c == Some(close) {
            // `=>` and `->` do not close a generic list.
            if close == '>' && matches!(at(text, i - 1), Some('=' | '-')) {
                i += 1;
                continue;
            }
            depth -= 1;
        }
        i += 1;
    }
    (depth == 0).then_some(i)
}

/// The first index outside brackets and literals where `found` answers true. Brackets are not offered.
pub(crate) fn find_top_level(
    text: &[u16],
    skip: Skip,
    mut found: impl FnMut(usize, char) -> bool,
) -> Option<usize> {
    let (mut parens, mut brackets, mut braces, mut angles) = (0u32, 0u32, 0u32, 0u32);
    let mut i = 0;
    while i < text.len() {
        let after = skip(text, i);
        if after > i {
            i = after;
            continue;
        }
        let c = at(text, i).unwrap_or_default();
        match c {
            '(' => parens += 1,
            ')' => parens = parens.saturating_sub(1),
            '[' => brackets += 1,
            ']' => brackets = brackets.saturating_sub(1),
            '{' => braces += 1,
            '}' => braces = braces.saturating_sub(1),
            '<' => angles += 1,
            '>' if i == 0 || !matches!(at(text, i - 1), Some('=' | '-')) => {
                angles = angles.saturating_sub(1)
            }
            _ => {
                if parens == 0 && brackets == 0 && braces == 0 && angles == 0 && found(i, c) {
                    return Some(i);
                }
            }
        }
        i += 1;
    }
    None
}

/// The trimmed, non-empty parts of `text` between top-level `separator`s.
pub(crate) fn split_top_level(text: &[u16], separator: char, skip: Skip) -> Vec<&[u16]> {
    let mut cuts = Vec::new();
    find_top_level(text, skip, |i, c| {
        if c == separator {
            cuts.push(i);
        }
        false
    });
    let mut parts = Vec::new();
    let mut start = 0;
    for cut in cuts {
        parts.push(trim(&text[start..cut]));
        start = cut + 1;
    }
    let tail = trim(&text[start..]);
    if !tail.is_empty() {
        parts.push(tail);
    }
    // Empty lines are dropped; empty parameters between commas are kept.
    if separator == '\n' {
        parts.retain(|part| !part.is_empty());
    }
    parts
}

fn has_top_level_param_feature(inner: &[u16], skip: Skip) -> bool {
    find_top_level(inner, skip, |i, c| {
        matches!(c, ',' | ':' | '?') || starts_with(inner, i, "...")
    })
    .is_some()
}

pub(crate) fn is_receiver_param(param: &[u16], rust_or_method: bool) -> bool {
    static SELF: LazyLock<Regex> = LazyLock::new(|| {
        pattern(r"^(?:&(?:'[A-Za-z_][A-Za-z0-9_]*{s}+)?(?:mut{s}+)?|mut{s}+)?self$")
    });
    static THIS: LazyLock<Regex> = LazyLock::new(|| pattern(r"^this(?:{s}*:(?s:.)+)?$"));
    static TYPED_SELF: LazyLock<Regex> = LazyLock::new(|| pattern(r"^self{s}*:(?s:.)+$"));
    let text = string(trim(param));
    SELF.is_match(&text) || THIS.is_match(&text) || (rust_or_method && TYPED_SELF.is_match(&text))
}

const HEADER_KEYWORDS: &[&str] = &[
    "export",
    "default",
    "declare",
    "abstract",
    "static",
    "readonly",
    "public",
    "private",
    "protected",
    "override",
    "async",
    "unsafe",
    "const",
    "function",
    "fn",
    "new",
    "get",
    "set",
    "constructor",
];

/// The parameter list of a callable signature.
pub(crate) struct CallableParams {
    /// Index of its `(`.
    pub open: usize,
    /// Index after its `)`.
    pub close: usize,
    /// A receiver may be written `self: T`.
    pub rust_or_method: bool,
}

/// Result of stepping past the header tokens of a callable signature.
struct HeaderScan {
    index: usize,
    has_fn_keyword: bool,
    has_header: bool,
}

fn scan_callable_header(text: &[u16], skip: Skip) -> Option<HeaderScan> {
    let space = |i| skip_space_and_comments(text, i, skip);
    let balanced = |i, open, close| skip_balanced(text, i, open, close, skip);
    let mut i = space(0);
    let mut has_fn_keyword = false;
    let mut has_header = false;

    while i < text.len() {
        i = space(i);
        let c = at(text, i)?;
        if c == '@' {
            i = space(run_end(text, i + 1, |c| {
                c.is_ascii_alphanumeric() || c == '_' || c == ':'
            }));
            if at(text, i) == Some('(') {
                i = balanced(i, '(', ')')?;
            }
            continue;
        }
        if c == '<' {
            i = balanced(i, '<', '>')?;
            has_header = true;
            continue;
        }
        if c == '(' {
            break;
        }
        if !is_word_start(c) {
            return None;
        }
        let word_start = i;
        i = run_end(text, i, is_word);
        match string(&text[word_start..i]).as_str() {
            "pub" => {
                i = space(i);
                if at(text, i) == Some('(') {
                    i = balanced(i, '(', ')')?;
                }
            }
            "extern" => {
                i = space(i);
                if at(text, i) == Some('"') {
                    let next = skip(text, i);
                    if next <= i {
                        return None;
                    }
                    i = next;
                }
            }
            "type" => {
                i = space(run_end(text, space(i), is_word));
                if at(text, i) == Some('<') {
                    i = space(balanced(i, '<', '>')?);
                }
                if at(text, i) != Some('=') {
                    return None;
                }
                i += 1;
                has_header = true;
            }
            word if HEADER_KEYWORDS.contains(&word) => {
                has_fn_keyword |= word == "fn" || word == "function";
                if word == "const" {
                    let ahead = space(i);
                    if starts_with(text, ahead, "fn") && !at(text, ahead + 2).is_some_and(is_word) {
                        continue;
                    }
                    // `const foo: (a: T) => R` and `const foo = (a: T) => R`.
                    if at(text, ahead).is_some_and(is_word_start) {
                        let after_name = space(run_end(text, ahead, is_word));
                        if matches!(at(text, after_name), Some(':' | '=')) {
                            i = after_name + 1;
                        }
                    }
                }
                has_header = true;
            }
            _ => {
                // A callable name, or `name: (...) => ...`.
                has_header = true;
                i = space(i);
                if at(text, i) == Some('<') {
                    i = space(balanced(i, '<', '>')?);
                }
                match at(text, i) {
                    Some('(') => break,
                    Some(':' | '=') => i += 1,
                    _ => return None,
                }
            }
        }
    }
    Some(HeaderScan {
        index: i,
        has_fn_keyword,
        has_header,
    })
}

/// Walks the header of a trimmed signature to its parameter list. `None` if `text` is not callable.
pub(crate) fn callable_params(text: &[u16], skip: Skip) -> Option<CallableParams> {
    if matches!(at(text, 0), None | Some('{' | '[')) {
        return None;
    }
    let header = scan_callable_header(text, skip)?;
    let i = header.index;
    if at(text, i) != Some('(') {
        return None;
    }
    let close = skip_balanced(text, i, '(', ')', skip)?;
    let inner = trim(&text[i + 1..close - 1]);
    let after = trim(&text[close..]);
    let has_return = ["=>", "->", ":"]
        .iter()
        .any(|arrow| starts_with(after, 0, arrow));
    if !header.has_fn_keyword && !header.has_header && !has_return {
        if !after.is_empty() {
            return None;
        }
        if !inner.is_empty()
            && !has_top_level_param_feature(inner, skip)
            && !is_receiver_param(inner, false)
        {
            return None;
        }
    }
    Some(CallableParams {
        open: i,
        close,
        rust_or_method: header.has_fn_keyword || starts_with(after, 0, "->"),
    })
}

fn has_top_level_optional_or_default(param: &[u16]) -> bool {
    find_top_level(param, skip_literal_or_comment, |i, c| {
        let previous = i.checked_sub(1).and_then(|i| at(param, i));
        c == '?'
            || (c == '='
                && !matches!(at(param, i + 1), Some('>' | '='))
                && !matches!(previous, Some('=' | '!' | '<' | '>')))
    })
    .is_some()
}

fn parse_single_signature_arity(signature: &[u16]) -> Option<SignatureArity> {
    let text = trim(signature);
    let found = callable_params(text, skip_literal_or_comment)?;
    let inner = &text[found.open + 1..found.close - 1];
    let mut params = split_top_level(inner, ',', skip_literal_or_comment);
    if params
        .first()
        .is_some_and(|first| is_receiver_param(first, found.rust_or_method))
    {
        params.remove(0);
    }
    let mut min = 0;
    let mut has_rest = false;
    for (index, param) in params.iter().enumerate() {
        if starts_with(param, 0, "...") {
            has_rest = true;
        } else if !has_top_level_optional_or_default(param) {
            min = index as u32 + 1;
        }
    }
    Some(SignatureArity {
        min,
        max: if has_rest {
            u32::MAX
        } else {
            params.len() as u32
        },
    })
}

// @topic report-claim-checking
pub fn parse_signature_arity(signature: &str) -> Option<SignatureArity> {
    let text = units(signature);
    let lines = split_top_level(&text, '\n', skip_literal_or_comment);
    if lines.len() > 1
        && let Some(arities) = lines
            .into_iter()
            .map(parse_single_signature_arity)
            .collect::<Option<Vec<_>>>()
    {
        return arities.into_iter().reduce(|all, one| SignatureArity {
            min: all.min.min(one.min),
            max: all.max.max(one.max),
        });
    }
    parse_single_signature_arity(&text)
}
