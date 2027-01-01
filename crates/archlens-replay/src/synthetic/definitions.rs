use super::fixtures::SignatureArity;
use super::scan::{
    BLOCK_DECL_RE, LEADING_MOD_RE, LEADING_PUB_RE, PUNCT_SPACE_RE, TRAILING_SEMI_BRACE_RE,
    TRAILING_SEMI_RE, TYPE_DECL_RE, WHITESPACE_RE, char_at, prev_ascii_byte, skip_balanced,
    skip_literal_or_comment, skip_whitespace_and_comments,
};

fn strip_comments(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'/' && matches!(bytes.get(i + 1), Some(b'/' | b'*')) {
            let next = skip_literal_or_comment(text, i, true, true);
            out.push(' ');
            i = if next > i { next } else { i + 1 };
            continue;
        }
        if matches!(b, b'"' | b'`' | b'\'') {
            let next = skip_literal_or_comment(text, i, true, true);
            if next > i {
                out.push_str(&text[i..next]);
                i = next;
                continue;
            }
        }
        if let Some((ch, len)) = char_at(text, i) {
            out.push(ch);
            i += len;
        } else {
            break;
        }
    }
    out
}

fn extract_declared_name_and_strip(raw: &str) -> (Option<String>, String) {
    let stripped = strip_comments(raw);
    let mut text = WHITESPACE_RE.replace_all(&stripped, " ").trim().to_string();
    loop {
        if let Some(m) = LEADING_MOD_RE.find(&text) {
            text = text[m.end()..].trim_start().to_string();
            continue;
        }
        if let Some(m) = LEADING_PUB_RE.find(&text) {
            text = text[m.end()..].trim_start().to_string();
            continue;
        }
        break;
    }

    if let Some(caps) = BLOCK_DECL_RE.captures(&text) {
        let declared_name = caps.get(2).map(|m| m.as_str().to_string());
        let mut i = skip_whitespace_and_comments(&text, caps.get(0).unwrap().end(), true, true);
        if text.as_bytes().get(i) == Some(&b'<')
            && let Some(next) = skip_balanced(&text, i, b'<', b'>', true, true)
            && next > i
        {
            i = skip_whitespace_and_comments(&text, next, true, true);
        }
        if text.as_bytes().get(i) == Some(&b'{') {
            let body = TRAILING_SEMI_RE
                .replace(text[i..].trim(), "")
                .trim()
                .to_string();
            return (declared_name, body);
        }
        return (declared_name, text);
    }

    if let Some(caps) = TYPE_DECL_RE.captures(&text) {
        let declared_name = caps.get(1).map(|m| m.as_str().to_string());
        let mut i = skip_whitespace_and_comments(&text, caps.get(0).unwrap().end(), true, true);
        if text.as_bytes().get(i) == Some(&b'<')
            && let Some(next) = skip_balanced(&text, i, b'<', b'>', true, true)
            && next > i
        {
            i = skip_whitespace_and_comments(&text, next, true, true);
        }
        if text.as_bytes().get(i) == Some(&b'=') {
            let body = TRAILING_SEMI_RE
                .replace(text[i + 1..].trim(), "")
                .trim()
                .to_string();
            return (declared_name, body);
        }
        return (declared_name, text);
    }

    (None, text)
}

fn normalize_body_delimiters(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut stack: Vec<u8> = Vec::new();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if matches!(b, b'"' | b'`' | b'\'') {
            let next = skip_literal_or_comment(text, i, true, true);
            if next > i {
                out.push_str(&text[i..next]);
                i = next;
                continue;
            }
        }
        let Some((ch, len)) = char_at(text, i) else {
            break;
        };
        if matches!(ch, '{' | '(' | '[') {
            stack.push(ch as u8);
            out.push(ch);
        } else if ch == '<'
            && bytes.get(i + 1) != Some(&b'=')
            && prev_ascii_byte(text, i) != Some(b'=')
        {
            stack.push(b'<');
            out.push(ch);
        } else if matches!(ch, '}' | ')' | ']') {
            stack.pop();
            out.push(ch);
        } else if ch == '>' && !matches!(prev_ascii_byte(text, i), Some(b'=' | b'-')) {
            if stack.last() == Some(&b'<') {
                stack.pop();
            }
            out.push(ch);
        } else if ch == ',' && stack.last() == Some(&b'{') {
            out.push(';');
        } else {
            out.push(ch);
        }
        i += len;
    }
    let collapsed = WHITESPACE_RE.replace_all(&out, " ");
    let trimmed = collapsed.trim();
    let spaced = PUNCT_SPACE_RE.replace_all(trimmed, "$1");
    let no_semi_brace = TRAILING_SEMI_BRACE_RE.replace_all(&spaced, "}");
    TRAILING_SEMI_RE.replace(&no_semi_brace, "").to_string()
}

/// Strips outer declaration wrappers and normalizes whitespace, punctuation spacing, and `{...}` delimiters.
/// Mirrors `src/report/port-types.ts:normalizeTypeDefForComparison`.
pub fn normalize_type_def_for_comparison(text: &str) -> String {
    let (_name, body) = extract_declared_name_and_strip(text);
    normalize_body_delimiters(&body)
}

pub(super) fn types_match_semantically(authored: &str, derived: &str) -> bool {
    let (a_name, a_body) = extract_declared_name_and_strip(authored);
    let (d_name, d_body) = extract_declared_name_and_strip(derived);
    if let (Some(an), Some(dn)) = (&a_name, &d_name)
        && an != dn
    {
        return false;
    }
    normalize_body_delimiters(&a_body) == normalize_body_delimiters(&d_body)
}

pub(super) fn arities_contradict(
    authored: &str,
    derived: &str,
) -> Option<(SignatureArity, SignatureArity)> {
    let d = super::arity::parse_signature_arity(derived)?;
    let a = super::arity::parse_signature_arity(authored)?;
    let a_max = a.max.unwrap_or(usize::MAX);
    let d_max = d.max.unwrap_or(usize::MAX);
    if a_max < d.min || a.min > d_max {
        Some((a, d))
    } else {
        None
    }
}

pub(super) fn format_arity_range(arity: SignatureArity) -> String {
    match arity.max {
        None => format!("{}+", arity.min),
        Some(max) if arity.min == max => arity.min.to_string(),
        Some(max) => format!("{}..{max}", arity.min),
    }
}
