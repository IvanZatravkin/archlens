use std::sync::LazyLock;

use archlens_report_model::text_scan::{at, pattern};
use regex::Regex;

use super::bodies::{
    ScanLanguage, Span, before, closing_brace, line_start, literal_end, opens_bracket, slice, space,
};

static TYPE_DECL: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?-u:\b)(?:type|interface|declare)(?-u:\b)"));
static TYPE_DECL_START: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"^(?:export{s}+)?(?:type|interface|declare)(?-u:\b)"));
static VAR_DECL: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?-u:\b)(?:const|let|var)(?-u:\b)"));
static VAR_DECL_START: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"^(?:export{s}+)?(?:const|let|var)(?-u:\b)"));

/// A concise-body arrow (`=> expr`) span starting at `start` when no `{ ... }` body opens.
pub(super) fn concise_arrow_block(
    code: &[u16],
    start: usize,
    lang: ScanLanguage,
    text: &[u16],
) -> Option<Span> {
    if lang != ScanLanguage::Ecmascript {
        return None;
    }
    let line_before = slice(code, line_start(code, start), start);
    let rest = slice(code, start, code.len());
    if TYPE_DECL.is_match(&line_before) || TYPE_DECL_START.is_match(&rest) {
        return None;
    }
    let has_var_decl = VAR_DECL.is_match(&line_before) || VAR_DECL_START.is_match(&rest);
    let mut stack: Vec<char> = Vec::new();
    let mut arrow = None;
    let mut in_type = false;
    let mut j = start;
    while j < code.len() {
        if space(code[j]) {
            j += 1;
            continue;
        }
        let ch = at(code, j);
        let previous = before(code, j);
        let next = at(code, j + 1);
        let top = stack.last().copied();
        if opens_bracket(code, j, ch) {
            stack.extend(ch);
        } else if matches!(ch, Some(')' | ']')) {
            let want = if ch == Some(')') { '(' } else { '[' };
            let Some(open) = stack.iter().rposition(|&c| c == want) else {
                break;
            };
            stack.truncate(open);
        } else if ch == Some('>') && top == Some('<') && !matches!(previous, Some('-' | '=')) {
            stack.pop();
        } else if stack.is_empty()
            && has_var_decl
            && ch == Some(':')
            && previous != Some(':')
            && next != Some(':')
        {
            in_type = true;
        } else if stack.is_empty()
            && ch == Some('=')
            && !matches!(next, Some('=' | '>'))
            && !matches!(previous, Some('=' | '!' | '<' | '>'))
        {
            in_type = false;
        } else if ch == Some('=') && next == Some('>') {
            if !in_type && (stack.is_empty() || (stack.len() == 1 && top == Some('('))) {
                arrow = Some(j);
                break;
            }
            j += 1;
        } else if (ch == Some(';') && stack.is_empty()) || ch == Some('}') {
            break;
        } else if ch == Some('{') {
            j = closing_brace(code, j)?;
        }
        j += 1;
    }
    let masked_quote =
        |i: usize| at(code, i) == Some(' ') && matches!(at(text, i), Some('"' | '\'' | '`'));
    let mut body = arrow? + 2;
    while body < code.len() && space(code[body]) && !masked_quote(body) {
        body += 1;
    }
    if body >= code.len() || at(code, body) == Some('{') {
        return None;
    }
    Some(Span {
        from: start,
        to: expression_end(code, body, lang, text, masked_quote),
    })
}

/// Where the arrow's expression body starting at `body` ends.
fn expression_end(
    code: &[u16],
    body: usize,
    lang: ScanLanguage,
    text: &[u16],
    masked_quote: impl Fn(usize) -> bool,
) -> usize {
    let mut stack: Vec<char> = Vec::new();
    let mut seen_token = false;
    let mut last: Option<char> = None;
    let mut j = body;
    while j < code.len() {
        if masked_quote(j) {
            seen_token = true;
            last = at(text, j);
            j = literal_end(text, j, lang).max(j + 1);
            continue;
        }
        let ch = at(code, j);
        if ch == Some('\n') {
            if stack.is_empty() && seen_token {
                let mut k = j + 1;
                while matches!(at(code, k), Some(' ' | '\t' | '\r')) {
                    k += 1;
                }
                let continues_before = last.is_some_and(|c| "+-*/%?:&|^=<>.,!(~[{".contains(c));
                let continues_after = at(code, k).is_some_and(|c| ".?:&|+-*/%=<>)]},;".contains(c));
                if !continues_before && !continues_after {
                    return j;
                }
            }
            j += 1;
            continue;
        }
        if space(code[j]) {
            j += 1;
            continue;
        }
        seen_token = true;
        match ch {
            Some('(' | '[' | '{') => stack.extend(ch),
            Some(')' | ']' | '}') => {
                let want = match ch {
                    Some(')') => '(',
                    Some(']') => '[',
                    _ => '{',
                };
                match stack.iter().rposition(|&c| c == want) {
                    Some(open) => stack.truncate(open),
                    None => return j,
                }
            }
            Some(';') if stack.is_empty() => return j + 1,
            Some(',') if stack.is_empty() => return j,
            _ => {}
        }
        last = ch;
        j += 1;
    }
    code.len()
}
