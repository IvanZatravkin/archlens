//! Compact signature and first-line doc extraction from captured source text.

use archlens_types::{EngineEntity, collapse_space};

use super::{attr_str, is_rust_provider};

const MAX_TEXT: usize = 240;

fn cap(text: &str) -> String {
    let clean = collapse_space(text);
    if clean.chars().count() <= MAX_TEXT {
        return clean;
    }
    let mut out: String = clean.chars().take(MAX_TEXT - 1).collect();
    out.truncate(out.trim_end().len());
    out.push('…');
    out
}

pub(super) fn extract_doc(provider: &str, text: &str, line: u32) -> Option<String> {
    let lines: Vec<&str> = text.lines().collect();
    let idx = usize::try_from(line.checked_sub(1)?).ok()?;
    if idx >= lines.len() {
        return None;
    }
    let raw = if is_rust_provider(provider) {
        rust_doc(&lines, idx)
    } else {
        ts_doc(&lines, idx)
    }?;
    let out = cap(&raw);
    (!out.is_empty()).then_some(out)
}

fn rust_doc(lines: &[&str], mut idx: usize) -> Option<String> {
    let mut first = None;
    while idx > 0 {
        idx -= 1;
        let t = lines[idx].trim();
        if t.is_empty() {
            break;
        }
        if let Some(body) = t.strip_prefix("///").filter(|_| !t.starts_with("////"))
            && !body.trim().is_empty()
        {
            first = Some(body.trim().to_string());
        } else if t.starts_with("#[") {
            if let Some(body) = t
                .strip_prefix("#[doc")
                .and_then(|r| r.trim_start().strip_prefix('='))
                .and_then(|r| r.trim_start().strip_suffix(']'))
                .map(|r| r.trim().trim_matches('"').trim())
                .filter(|b| !b.is_empty())
            {
                first = Some(body.to_string());
            }
        } else if t.ends_with("*/")
            && let Some((start, line)) = doc_block(lines, idx)
        {
            first = line.or(first);
            idx = start;
        } else {
            break;
        }
    }
    first
}

fn ts_doc(lines: &[&str], mut idx: usize) -> Option<String> {
    while idx > 0 {
        idx -= 1;
        let t = lines[idx].trim();
        if t.is_empty() {
            break;
        }
        if t.starts_with('@') || matches!(t, "export" | "export default" | "declare") {
            continue;
        }
        return t
            .ends_with("*/")
            .then(|| doc_block(lines, idx)?.1)
            .flatten();
    }
    None
}

fn doc_block(lines: &[&str], end: usize) -> Option<(usize, Option<String>)> {
    let mut start = end;
    while !lines[start].contains("/*") {
        start = start.checked_sub(1)?;
    }
    let open = lines[start].trim_start();
    if !open.starts_with("/**") || open.starts_with("/**/") {
        return None;
    }
    let first = lines[start..=end].iter().enumerate().find_map(|(i, raw)| {
        let mut s = raw.trim();
        if i == 0 {
            s = s.strip_prefix("/**").unwrap_or(s);
        }
        if start + i == end {
            s = s.strip_suffix("*/").unwrap_or(s);
        }
        let s = s.trim_start_matches('*').trim();
        (!s.is_empty() && !s.chars().all(|c| c == '*')).then(|| s.to_string())
    });
    Some((start, first))
}

pub(super) fn extract_signature(
    provider: &str,
    decl: &EngineEntity,
    source: Option<&str>,
) -> Option<String> {
    let is_rust = is_rust_provider(provider);
    if is_rust {
        for key in ["signature", "typeText"] {
            if let Some(raw) = attr_str(&decl.attrs, key)
                .map(cap)
                .filter(|s| !s.is_empty())
            {
                return Some(raw);
            }
        }
    }
    let lines: Vec<&str> = source?.lines().collect();
    let start = usize::try_from(decl.location.line.checked_sub(1)?).ok()?;
    let end = decl
        .location
        .end_line
        .and_then(|l| usize::try_from(l).ok())
        .unwrap_or(lines.len())
        .min(lines.len())
        .min(start + 8)
        .max(start + 1);
    let chunk = lines.get(start..end)?.join(" ");
    let out = cap(trim_header(&chunk, is_rust));
    (!out.is_empty()).then_some(out)
}

fn trim_header(text: &str, rust: bool) -> &str {
    let is_type = text.trim_start().starts_with("type ")
        || text.trim_start().starts_with("pub type ")
        || text.trim_start().starts_with("export type ");
    let bytes = text.as_bytes();
    let (mut paren, mut angle, mut bracket, mut brace) = (0i32, 0i32, 0i32, 0i32);
    let (mut saw_eq, mut saw_arrow, mut last) = (false, false, 0u8);
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        let next = bytes.get(i + 1).copied();
        let top = paren == 0 && angle == 0 && bracket == 0 && brace == 0;
        match b {
            b'(' => paren += 1,
            b')' => paren = (paren - 1).max(0),
            b'[' => bracket += 1,
            b']' => bracket = (bracket - 1).max(0),
            b'<' if next != Some(b'=') && next != Some(b'<') => angle += 1,
            b'>' if last != b'=' && last != b'-' && angle > 0 => angle -= 1,
            b';' if top => return text[..i].trim(),
            b'=' if !rust && top && next == Some(b'>') => {
                saw_arrow = true;
                last = b'>';
                i += 2;
                continue;
            }
            b'=' if top && next != Some(b'=') && !matches!(last, b'!' | b'<' | b'>') => {
                saw_eq = true;
                if rust && !is_type {
                    return text[..i].trim();
                }
            }
            b'{' if top => {
                if (is_type && saw_eq) || (!rust && !saw_arrow && last == b':') {
                    brace += 1;
                } else if !rust && saw_eq && !saw_arrow {
                    let head = text[..i].trim_end();
                    return head.strip_suffix('=').unwrap_or(head).trim();
                } else {
                    return text[..i].trim();
                }
            }
            b'{' => brace += 1,
            b'}' => brace = (brace - 1).max(0),
            _ => {}
        }
        if !b.is_ascii_whitespace() {
            last = b;
        }
        i += 1;
    }
    text.trim()
}
