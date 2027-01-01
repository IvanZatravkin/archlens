use std::sync::LazyLock;

use archlens_core::js::{self, collapse_space};
use archlens_types::is_js_space;
use regex::Regex;

use crate::contract_proof::{
    callable_params, find_top_level, is_receiver_param, is_word, is_word_start, skip_balanced,
    split_top_level,
};
use archlens_report_model::text_scan::{
    at, find, pattern, run_end, skip_quote, skip_space_and_comments, skip_string, starts_with,
    string, trim, units,
};

/// Advances past a string literal, Rust raw string, lifetime, or (nesting) comment at `index`.
pub(super) fn skip_literal_or_comment(text: &[u16], index: usize) -> usize {
    match (at(text, index), at(text, index + 1)) {
        (Some('r'), Some('"' | '#')) => {
            let start = run_end(text, index + 1, |c| c == '#');
            if at(text, start) != Some('"') {
                return index;
            }
            let closing = format!("\"{}", "#".repeat(start - index - 1));
            find(text, start + 1, &closing).map_or(text.len(), |end| end + closing.len())
        }
        (Some('"' | '`'), _) => skip_string(text, index),
        (Some('\''), _) => skip_quote(text, index),
        (Some('/'), Some('/')) => find(text, index + 2, "\n").map_or(text.len(), |nl| nl + 1),
        (Some('/'), Some('*')) => {
            let mut depth = 1;
            let mut i = index + 2;
            while i < text.len() && depth > 0 {
                if starts_with(text, i, "/*") {
                    depth += 1;
                    i += 2;
                } else if starts_with(text, i, "*/") {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            i
        }
        _ => index,
    }
}

pub(super) fn balanced(text: &[u16], start: usize, open: char, close: char) -> Option<usize> {
    skip_balanced(text, start, open, close, skip_literal_or_comment)
}

pub(super) fn space_and_comments(text: &[u16], start: usize) -> usize {
    skip_space_and_comments(text, start, skip_literal_or_comment)
}

fn strip_comments(raw: &str) -> String {
    let text = units(raw);
    let mut out = Vec::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        let c = at(&text, i);
        if c == Some('/') && matches!(at(&text, i + 1), Some('/' | '*')) {
            let next = skip_literal_or_comment(&text, i);
            out.push(u16::from(b' '));
            i = if next > i { next } else { i + 1 };
            continue;
        }
        if matches!(c, Some('"' | '`' | '\'')) {
            let next = skip_literal_or_comment(&text, i);
            if next > i {
                out.extend_from_slice(&text[i..next]);
                i = next;
                continue;
            }
        }
        out.push(text[i]);
        i += 1;
    }
    string(&out)
}

struct Declaration {
    declared_name: Option<String>,
    body: String,
}

fn extract_declared_name_and_strip(raw: &str) -> Declaration {
    static MODIFIER: LazyLock<Regex> = LazyLock::new(|| pattern("^(?:export|default|declare){s}+"));
    static PUB: LazyLock<Regex> = LazyLock::new(|| pattern(r"^pub(?:{s}*\([^)]*\))?{s}+"));
    static BLOCK: LazyLock<Regex> =
        LazyLock::new(|| pattern("^(?:interface|struct|enum){s}+([A-Za-z_$][A-Za-z0-9_$]*)"));
    static ALIAS: LazyLock<Regex> =
        LazyLock::new(|| pattern("^type{s}+([A-Za-z_$][A-Za-z0-9_$]*)"));

    let collapsed = collapse_space(&strip_comments(raw));
    let mut text = collapsed.as_str();
    while let Some(found) = MODIFIER.find(text).or_else(|| PUB.find(text)) {
        text = js::js_trim_start(&text[found.end()..]);
    }

    let block = BLOCK.captures(text);
    let is_block = block.is_some();
    let Some(found) = block.or_else(|| ALIAS.captures(text)) else {
        return Declaration {
            declared_name: None,
            body: text.to_string(),
        };
    };
    let code = units(text);
    // The matched head is ASCII, so its byte length is its unit length.
    let mut i = space_and_comments(&code, found[0].len());
    if at(&code, i) == Some('<')
        && let Some(next) = balanced(&code, i, '<', '>')
    {
        i = space_and_comments(&code, next);
    }
    let body_start = match at(&code, i) {
        Some('{') if is_block => Some(i),
        Some('=') if !is_block => Some(i + 1),
        _ => None,
    };
    Declaration {
        declared_name: Some(found[1].to_string()),
        body: body_start.map_or_else(
            || text.to_string(),
            |start| js::js_trim(string(&code[start..]).trim_end_matches(';')).to_string(),
        ),
    }
}

/// Whether `text` goes on with `]:`, the end of a destructured array parameter before its type.
fn closes_array_pattern(text: &[u16]) -> bool {
    let mut rest = text
        .iter()
        .filter(|&&unit| !char::from_u32(unit.into()).is_some_and(is_js_space));
    rest.next() == Some(&u16::from(b']')) && rest.next() == Some(&u16::from(b':'))
}

fn normalize_body_delimiters(raw: &str) -> String {
    static PUNCTUATION: LazyLock<Regex> =
        LazyLock::new(|| pattern(r"{s}*(=>|->|[(),:;<>{}\[\]|\&?]){s}*"));
    let text = units(raw);
    let mut stack = Vec::new();
    let mut out = Vec::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        let c = at(&text, i).unwrap_or_default();
        if matches!(c, '"' | '`' | '\'') {
            let next = skip_literal_or_comment(&text, i);
            if next > i {
                out.extend_from_slice(&text[i..next]);
                i = next;
                continue;
            }
        }
        let previous = i.checked_sub(1).and_then(|i| at(&text, i));
        let mut unit = text[i];
        match c {
            '{' | '(' | '[' => stack.push(c),
            '<' if at(&text, i + 1) != Some('=') && previous != Some('=') => stack.push('<'),
            '}' | ')' | ']' => {
                stack.pop();
            }
            '>' if !matches!(previous, Some('=' | '-')) => {
                if stack.last() == Some(&'<') {
                    stack.pop();
                }
            }
            ',' if stack.last() == Some(&'{') => unit = u16::from(b';'),
            // the one departure from TypeScript: today's compiler closes such a pattern with a
            // comma even where the source has none, and Rust's does not
            ',' if closes_array_pattern(&text[i + 1..]) => {
                i += 1;
                continue;
            }
            _ => {}
        }
        out.push(unit);
        i += 1;
    }
    let collapsed = collapse_space(&string(&out));
    PUNCTUATION
        .replace_all(&collapsed, "$1")
        .replace(";}", "}")
        .trim_end_matches(';')
        .to_string()
}

// @topic report-claim-checking
pub fn normalize_type_def_for_comparison(text: &str) -> String {
    normalize_body_delimiters(&extract_declared_name_and_strip(text).body)
}

fn elide_single_param(param: &[u16], rust_or_method: bool) -> String {
    static NAME: LazyLock<Regex> =
        LazyLock::new(|| pattern("^(?:mut{s}+)?[A-Za-z_$][A-Za-z0-9_$]*$"));
    static REST_NAME: LazyLock<Regex> = LazyLock::new(|| pattern("^[A-Za-z_$][A-Za-z0-9_$]*$"));
    let trimmed = trim(param);
    if trimmed.is_empty() {
        return String::new();
    }
    if is_receiver_param(trimmed, rust_or_method) {
        return string(trimmed);
    }
    let Some(colon) = find_top_level(trimmed, skip_literal_or_comment, |i, c| {
        c == ':' && at(trimmed, i + 1) != Some(':') && (i == 0 || at(trimmed, i - 1) != Some(':'))
    }) else {
        return elide_param_names(&string(trimmed));
    };

    let optional = colon > 0 && at(trimmed, colon - 1) == Some('?');
    let lhs = trim(&trimmed[..if optional { colon - 1 } else { colon }]);
    let rhs = elide_param_names(&string(trim(&trimmed[colon + 1..])));
    let suffix = if optional { "?" } else { "" };

    // WGSL `@attr(...)` prefixes stay; only the local name goes.
    let mut attr_end = 0;
    while attr_end < lhs.len() {
        attr_end = space_and_comments(lhs, attr_end);
        if at(lhs, attr_end) != Some('@') {
            break;
        }
        attr_end = run_end(lhs, attr_end + 1, |c| {
            c.is_ascii_alphanumeric() || c == '_' || c == ':'
        });
        attr_end = space_and_comments(lhs, attr_end);
        if at(lhs, attr_end) == Some('(') {
            let Some(next) = balanced(lhs, attr_end, '(', ')') else {
                break;
            };
            attr_end = next;
        }
    }
    let prefix = string(trim(&lhs[..attr_end]));
    let name = string(trim(&lhs[attr_end..]));

    if name.is_empty() || NAME.is_match(&name) {
        if name == "self" || name == "mut self" {
            return string(trimmed);
        }
        let gap = if prefix.is_empty() { "" } else { " " };
        return format!("{prefix}{gap}{rhs}{suffix}");
    }
    if let Some(rest) = name.strip_prefix("...") {
        let rest = js::js_trim(rest);
        if rest.is_empty() || REST_NAME.is_match(rest) {
            return format!("...{rhs}{suffix}");
        }
    }
    if name.starts_with(['{', '[']) {
        return format!("{rhs}{suffix}");
    }
    format!("{}{suffix}: {rhs}", string(lhs))
}

// @topic report-claim-checking
pub fn elide_param_names(signature: &str) -> String {
    static RETURN: LazyLock<Regex> = LazyLock::new(|| pattern("^({s}*(?:=>|->|:){s}*)((?s:.)+)$"));
    let code = units(signature);
    let text = trim(&code);
    let Some(found) = callable_params(text, skip_literal_or_comment) else {
        return signature.to_string();
    };
    let prefix = string(&text[..found.open]);
    let params = split_top_level(
        &text[found.open + 1..found.close - 1],
        ',',
        skip_literal_or_comment,
    )
    .into_iter()
    .map(|param| elide_single_param(param, found.rust_or_method))
    .collect::<Vec<_>>()
    .join(", ");
    let mut after = string(&text[found.close..]);
    if let Some(arrow) = RETURN.captures(&after) {
        after = format!("{}{}", &arrow[1], elide_param_names(&arrow[2]));
    }
    format!("{prefix}({params}){after}")
}

struct Callable {
    name: Option<String>,
    body: String,
}

fn strip_callable_wrapper_for_compare(raw: &str) -> Callable {
    static ATTRIBUTE: LazyLock<Regex> =
        LazyLock::new(|| pattern(r"@[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?{s}*"));
    let clean = collapse_space(&ATTRIBUTE.replace_all(&strip_comments(raw), ""));
    let text = units(&clean);
    let mut i = 0;
    let mut saw_fn = false;
    let mut name = None;
    while i < text.len() {
        i = run_end(&text, i, is_js_space);
        let c = at(&text, i);
        if c == Some('<') && saw_fn {
            let Some(next) = balanced(&text, i, '<', '>') else {
                break;
            };
            i = next;
            continue;
        }
        if c == Some('(') && saw_fn {
            return Callable {
                name,
                body: string(&text[i..]),
            };
        }
        if c.is_some_and(is_word_start) {
            let start = i;
            i = run_end(&text, i, is_word);
            match string(&text[start..i]).as_str() {
                "pub" => {
                    i = run_end(&text, i, is_js_space);
                    if at(&text, i) == Some('(') {
                        let Some(next) = balanced(&text, i, '(', ')') else {
                            break;
                        };
                        i = next;
                    }
                    continue;
                }
                "export" | "default" | "declare" | "async" | "unsafe" | "const" => continue,
                "fn" | "function" => {
                    saw_fn = true;
                    i = run_end(&text, i, is_js_space);
                    if at(&text, i).is_some_and(is_word_start) {
                        let name_start = i;
                        i = run_end(&text, i, is_word);
                        name = Some(string(&text[name_start..i]));
                    }
                    continue;
                }
                _ => {}
            }
        }
        break;
    }
    Callable {
        name: None,
        body: clean,
    }
}

fn normalize_single_arg_arrow_parens(norm: String) -> String {
    let text = units(&norm);
    if at(&text, 0) != Some('(') {
        return norm;
    }
    let Some(close) = balanced(&text, 0, '(', ')') else {
        return norm;
    };
    let inner = &text[1..close - 1];
    let rest = &text[close..];
    if (starts_with(rest, 0, "->") || starts_with(rest, 0, "=>"))
        && !inner.is_empty()
        && split_top_level(inner, ',', skip_literal_or_comment).len() == 1
    {
        return format!("{}{}", string(inner), string(rest));
    }
    norm
}

/// Both names present and different.
fn names_differ(a: &Option<String>, b: &Option<String>) -> bool {
    matches!((a, b), (Some(a), Some(b)) if a != b)
}

// @topic report-claim-checking
pub fn types_match_semantically(authored: &str, derived: &str) -> bool {
    let a = extract_declared_name_and_strip(authored);
    let d = extract_declared_name_and_strip(derived);
    if names_differ(&a.declared_name, &d.declared_name) {
        return false;
    }
    if normalize_body_delimiters(&a.body) == normalize_body_delimiters(&d.body) {
        return true;
    }
    let a = elide_param_names(authored);
    let d = elide_param_names(derived);
    if normalize_type_def_for_comparison(&a) == normalize_type_def_for_comparison(&d) {
        return true;
    }
    let a = strip_callable_wrapper_for_compare(&a);
    let d = strip_callable_wrapper_for_compare(&d);
    if names_differ(&a.name, &d.name) {
        return false;
    }
    normalize_single_arg_arrow_parens(normalize_body_delimiters(&a.body))
        == normalize_single_arg_arrow_parens(normalize_body_delimiters(&d.body))
}
