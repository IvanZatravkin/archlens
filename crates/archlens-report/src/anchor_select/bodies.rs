use std::sync::LazyLock;

use archlens_report_model::text_scan::{at, find, pattern, starts_with, string, units};
use archlens_types::is_js_space;
use regex::Regex;

// @topic anchor-resolution
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScanLanguage {
    Rust,
    Wgsl,
    Ecmascript,
}

fn is_word(c: Option<char>) -> bool {
    c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn is_ident(c: Option<char>) -> bool {
    is_word(c) || c == Some('$')
}

pub(super) fn space(unit: u16) -> bool {
    char::from_u32(u32::from(unit)).is_some_and(is_js_space)
}

pub(super) fn before(text: &[u16], index: usize) -> Option<char> {
    index.checked_sub(1).and_then(|i| at(text, i))
}

/// The index just past a Rust char literal (`'x'`, `'\n'`, `'\u{1F600}'`) opening at `i`. A lifetime
/// does not match, nor does a character outside the basic plane, which is two units.
fn rust_char_end(text: &[u16], i: usize) -> Option<usize> {
    let quote_at = |j: usize| (at(text, j) == Some('\'')).then_some(j + 1);
    let hex = |j: usize| at(text, j).is_some_and(|c| c.is_ascii_hexdigit());
    if at(text, i + 1) == Some('\\') {
        if starts_with(text, i + 2, "u{") {
            let mut end = i + 4;
            while hex(end) {
                end += 1;
            }
            if end > i + 4
                && at(text, end) == Some('}')
                && let Some(end) = quote_at(end + 1)
            {
                return Some(end);
            }
        }
        if at(text, i + 2) == Some('x')
            && hex(i + 3)
            && hex(i + 4)
            && let Some(end) = quote_at(i + 5)
        {
            return Some(end);
        }
        let escaped = *text.get(i + 2)?;
        return match escaped {
            0x0a | 0x0d | 0x2028 | 0x2029 => None,
            _ => quote_at(i + 3),
        };
    }
    let unit = *text.get(i + 1)?;
    if matches!(at(text, i + 1), Some('\\' | '\'' | '\n')) {
        return None;
    }
    // A surrogate is half a character; the closing quote cannot follow it.
    if (0xd800..0xe000).contains(&unit) {
        return None;
    }
    quote_at(i + 2)
}

/// The index just past a raw string opening at `i`: `r"`, `r#"`, `br##"`, `cr"`.
fn rust_raw_end(text: &[u16], i: usize) -> Option<usize> {
    let mut j = i + usize::from(matches!(at(text, i), Some('b' | 'c')));
    if at(text, j) != Some('r') {
        return None;
    }
    j += 1;
    let mut close = String::from("\"");
    while at(text, j) == Some('#') {
        close.push('#');
        j += 1;
    }
    if at(text, j) != Some('"') {
        return None;
    }
    Some(find(text, j + 1, &close).map_or(text.len(), |end| end + close.len()))
}

/// The index just past the comment or literal that opens at `i`, or `i` itself when none opens there.
pub(super) fn literal_end(text: &[u16], i: usize, lang: ScanLanguage) -> usize {
    let c = at(text, i);
    if c == Some('/') && at(text, i + 1) == Some('/') {
        return find(text, i, "\n").unwrap_or(text.len());
    }
    if c == Some('/') && at(text, i + 1) == Some('*') {
        return block_comment_end(text, i, lang != ScanLanguage::Ecmascript);
    }
    if lang == ScanLanguage::Rust
        && matches!(c, Some('r' | 'b' | 'c'))
        && !is_word(before(text, i))
        && let Some(end) = rust_raw_end(text, i)
    {
        return end;
    }
    match (c, lang) {
        (Some('"'), _) | (Some('\''), ScanLanguage::Ecmascript) => quoted_end(text, i, lang),
        (Some('\''), ScanLanguage::Rust) => rust_char_end(text, i).unwrap_or(i),
        (Some('`'), ScanLanguage::Ecmascript) => template_end(text, i),
        _ => i,
    }
}

/// The index just past the template literal opening at `i`. A `${ ... }` expression is code: it is
/// walked with the literal scanner, so a nested template, string or comment cannot end it early.
fn template_end(text: &[u16], i: usize) -> usize {
    let mut j = i + 1;
    while j < text.len() {
        match at(text, j) {
            Some('\\') => j += 1,
            Some('`') => return j + 1,
            Some('$') if at(text, j + 1) == Some('{') => {
                let mut depth = 1;
                j += 2;
                while j < text.len() && depth > 0 {
                    let end = literal_end(text, j, ScanLanguage::Ecmascript);
                    if end > j {
                        j = end;
                        continue;
                    }
                    match at(text, j) {
                        Some('{') => depth += 1,
                        Some('}') => depth -= 1,
                        _ => {}
                    }
                    j += 1;
                }
                j -= 1;
            }
            _ => {}
        }
        j += 1;
    }
    text.len()
}

/// Rust and WGSL block comments nest; TS/JS block comments do not.
fn block_comment_end(text: &[u16], i: usize, nested: bool) -> usize {
    let mut depth = 0i64;
    let mut j = i;
    while j < text.len() {
        if starts_with(text, j, "/*") && (nested || depth == 0) {
            depth += 1;
            j += 1;
        } else if starts_with(text, j, "*/") {
            depth -= 1;
            j += 1;
            if depth == 0 {
                return j + 1;
            }
        }
        j += 1;
    }
    text.len()
}

fn quoted_end(text: &[u16], i: usize, lang: ScanLanguage) -> usize {
    let quote = text[i];
    let mut j = i + 1;
    while j < text.len() {
        if at(text, j) == Some('\\') {
            j += 1;
        } else if text[j] == quote {
            return j + 1;
        } else if at(text, j) == Some('\n') && lang == ScanLanguage::Ecmascript {
            return j;
        }
        j += 1;
    }
    text.len()
}

pub(super) fn mask(text: &[u16], lang: ScanLanguage) -> Vec<u16> {
    let mut out = text.to_vec();
    let mut i = 0;
    while i < text.len() {
        let end = literal_end(text, i, lang);
        if end == i {
            i += 1;
            continue;
        }
        for unit in &mut out[i..end.min(text.len())] {
            if *unit != u16::from(b'\n') {
                *unit = u16::from(b' ');
            }
        }
        i = end;
    }
    out
}

// @topic anchor-resolution
/// `text` with every comment and string or char literal replaced by spaces; newlines and offsets
/// are kept.
pub fn mask_non_code(text: &str, language: ScanLanguage) -> String {
    string(&mask(&units(text), language))
}

/// `code.lastIndexOf('\n', index) + 1`.
pub(super) fn line_start(code: &[u16], index: usize) -> usize {
    code[..code.len().min(index + 1)]
        .iter()
        .rposition(|&u| u == u16::from(b'\n'))
        .map_or(0, |i| i + 1)
}

pub(super) fn slice(code: &[u16], from: usize, to: usize) -> String {
    let to = to.min(code.len());
    string(&code[from.min(to)..to])
}

#[derive(Clone, Copy)]
pub(super) struct Span {
    pub(super) from: usize,
    pub(super) to: usize,
}

/// Whether `(`, `[` or a generic `<` opens at `j`. `<` opens a generic only when it touches the name
/// before it and the type after it.
pub(super) fn opens_bracket(code: &[u16], j: usize, ch: Option<char>) -> bool {
    matches!(ch, Some('(' | '['))
        || (ch == Some('<')
            && before(code, j).is_some_and(|c| is_word(Some(c)) || c == ':' || c == '>')
            && at(code, j + 1).is_some_and(|c| is_word(Some(c)) || "&'([{".contains(c)))
}

/// The index of the `}` closing the `{` at `open` in masked code.
pub(super) fn closing_brace(code: &[u16], open: usize) -> Option<usize> {
    let mut depth = 0i64;
    for j in open..code.len() {
        match at(code, j) {
            Some('{') => depth += 1,
            Some('}') => {
                depth -= 1;
                if depth == 0 {
                    return Some(j);
                }
            }
            _ => {}
        }
    }
    None
}

struct InnerFn {
    depth: usize,
    params_closed: bool,
}

static FN_WORD: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?-u:\b)(?:fn|function)(?-u:\b)"));
static CALLBACK_LEAD: LazyLock<Regex> = LazyLock::new(|| pattern(r"(=>|[)|])$"));
static ASYNC_LEAD: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?-u:\b)(?:async|move)$"));
static TYPE_LEAD: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?:[:|&,]|(?-u:\b)is|(?-u:\b)asserts)$"));

/// The index of the `{` opening the body of the item whose header starts at `start`, or `None` when
/// a `;` ends the item first or the enclosing block closes before any body opens. Brackets in the
/// header are skipped, as are `{...}` groups inside them and a TS return-type literal after the
/// parameters. A `{` in a call's argument list is its callback body when it follows `=>`, `)`, `|`,
/// `async` or `move`, unless the list is a parameter list or the argument is a typed parameter.
pub(super) fn body_open(code: &[u16], start: usize) -> Option<usize> {
    let mut stack: Vec<char> = Vec::new();
    let mut outer_open: Option<usize> = None;
    let mut params_closed = false;
    let mut typed = false;
    let mut inner: Option<InnerFn> = None;
    let mut j = start;
    while j < code.len() {
        if space(code[j]) {
            j += 1;
            continue;
        }
        let ch = at(code, j);
        let previous = before(code, j);
        let top = stack.last().copied();
        if top == Some('(')
            && inner.is_none()
            && starts_with(code, j, "function")
            && !is_ident(previous)
            && !is_ident(at(code, j + 8))
        {
            inner = Some(InnerFn {
                depth: stack.len(),
                params_closed: false,
            });
            j += 8;
            continue;
        }
        if opens_bracket(code, j, ch) {
            if stack.is_empty() {
                outer_open = Some(j);
            }
            stack.extend(ch);
            typed = false;
        } else if matches!(ch, Some(')' | ']')) {
            let want = if ch == Some(')') { '(' } else { '[' };
            let open = stack.iter().rposition(|&c| c == want)?;
            stack.truncate(open);
            if open == 0 && ch == Some(')') {
                params_closed = true;
            }
            if let Some(found) = &mut inner {
                if open == found.depth && ch == Some(')') {
                    found.params_closed = true;
                } else if open < found.depth {
                    inner = None;
                }
            }
        } else if ch == Some('>') && top == Some('<') && !matches!(previous, Some('-' | '=')) {
            stack.pop();
        } else if stack.len() == 1 && top == Some('(') && ch == Some(',') {
            typed = false;
            if inner.as_ref().is_some_and(|found| found.depth == 1) {
                inner = None;
            }
        } else if stack.len() == 1
            && top == Some('(')
            && ch == Some(':')
            && previous != Some(':')
            && at(code, j + 1) != Some(':')
        {
            typed = true;
        } else if (ch == Some(';') && stack.is_empty()) || ch == Some('}') {
            return None;
        } else if ch == Some('{') {
            let lead = string(trim_end(&code[start..j]));
            let outer_fn_header = outer_open
                .is_some_and(|open| FN_WORD.is_match(&slice(code, line_start(code, open), open)));
            let wrapped_body = inner.as_ref().is_some_and(|found| {
                stack.len() == found.depth && found.params_closed && !TYPE_LEAD.is_match(&lead)
            });
            let callback = stack.len() == 1
                && top == Some('(')
                && !outer_fn_header
                && ((CALLBACK_LEAD.is_match(&lead) && !(typed && lead.ends_with("=>")))
                    || ASYNC_LEAD.is_match(&lead));
            let return_type = stack.is_empty() && params_closed && TYPE_LEAD.is_match(&lead);
            if wrapped_body || callback || (stack.is_empty() && !return_type) {
                return Some(j);
            }
            j = closing_brace(code, j)?;
        }
        j += 1;
    }
    None
}

/// `trimEnd`.
fn trim_end(text: &[u16]) -> &[u16] {
    &text[..text
        .iter()
        .rposition(|&u| !space(u))
        .map_or(0, |last| last + 1)]
}
