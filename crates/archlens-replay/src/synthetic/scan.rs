use regex::Regex;
use std::sync::LazyLock;

pub(super) static TS_EXT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\.[cm]?tsx?$").unwrap());
pub(super) static EXCLUDED_FIXTURE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\.d\.ts$|(?:^|/)(?:tests?|fixtures)/").unwrap());
pub(super) static TYPE_EXPORT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^export\s+(?:interface|type)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*(?:[={]|extends\s)")
        .unwrap()
});
pub(super) static FN_EXPORT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^export\s+(?:async\s+)?function\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(\s*[a-zA-Z_$][a-zA-Z0-9_$]*\s*:",
    )
    .unwrap()
});
pub(super) static CALL_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^\s*(?:return\s+|(?:const|let)\s+[a-zA-Z0-9_]+\s*=\s*)(?:await\s+)?([a-zA-Z_$][a-zA-Z0-9_$]*(?:\.[a-zA-Z0-9_]+)*)\(",
    )
    .unwrap()
});
pub(super) static RECEIVER_SELF_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:&(?:'[A-Za-z_][A-Za-z0-9_]*\s+)?(?:mut\s+)?|mut\s+)?self$").unwrap()
});
pub(super) static RECEIVER_THIS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)^this(?:\s*:.+)?$").unwrap());
pub(super) static RECEIVER_SELF_TYPED_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)^self\s*:.+$").unwrap());
pub(super) static LEADING_MOD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:export|default|declare)\s+").unwrap());
pub(super) static LEADING_PUB_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^pub(?:\s*\([^)]*\))?\s+").unwrap());
pub(super) static BLOCK_DECL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(interface|struct|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)").unwrap());
pub(super) static TYPE_DECL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^type\s+([A-Za-z_$][A-Za-z0-9_$]*)").unwrap());
pub(super) static WHITESPACE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").unwrap());
pub(super) static PUNCT_SPACE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s*(=>|->|[(),:;<>{}\[\]|&?])\s*").unwrap());
pub(super) static TRAILING_SEMI_BRACE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r";\}").unwrap());
pub(super) static TRAILING_SEMI_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r";+$").unwrap());

pub(super) fn is_header_keyword(word: &str) -> bool {
    matches!(
        word,
        "export"
            | "default"
            | "declare"
            | "abstract"
            | "static"
            | "readonly"
            | "public"
            | "private"
            | "protected"
            | "override"
            | "async"
            | "unsafe"
            | "const"
            | "function"
            | "fn"
            | "new"
            | "get"
            | "set"
            | "constructor"
    )
}

#[inline]
pub(super) fn char_at(text: &str, byte_idx: usize) -> Option<(char, usize)> {
    text.get(byte_idx..).and_then(|s| {
        let ch = s.chars().next()?;
        Some((ch, ch.len_utf8()))
    })
}

pub(super) fn is_ident_start(ch: char) -> bool {
    ch.is_ascii_alphabetic() || ch == '_' || ch == '$'
}

pub(super) fn is_ident_cont(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_' || ch == '$'
}

pub(super) fn is_attr_cont(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_' || ch == ':'
}

pub(super) fn prev_ascii_byte(text: &str, idx: usize) -> Option<u8> {
    if idx == 0 {
        None
    } else {
        text.as_bytes().get(idx - 1).copied()
    }
}

fn skip_char_or_lifetime(text: &str, index: usize) -> usize {
    let bytes = text.as_bytes();
    let Some((next, next_len)) = char_at(text, index + 1) else {
        return index;
    };
    if next == '\\' {
        let mut i = index + 1 + next_len;
        if let Some((_esc, elen)) = char_at(text, i) {
            i += elen;
        }
        while let Some((ch, len)) = char_at(text, i) {
            if ch == '\'' || ch == '\n' {
                break;
            }
            i += len;
        }
        return if bytes.get(i) == Some(&b'\'') {
            i + 1
        } else {
            index
        };
    }
    if next != '\'' && next != '\n' && bytes.get(index + 1 + next_len) == Some(&b'\'') {
        return index + 1 + next_len + 1;
    }
    if next.is_ascii_alphabetic() || next == '_' {
        let rest = &text[index + 1..];
        let close = rest.find('\'');
        let nl = rest.find('\n');
        if let Some(rel_close) = close
            && nl.is_none_or(|rel_nl| rel_close < rel_nl)
        {
            let after_idx = index + 1 + rel_close + 1;
            let after_ok = match char_at(text, after_idx) {
                None => true,
                Some((ch, _)) => !(ch.is_ascii_alphanumeric() || ch == '_'),
            };
            if after_ok {
                return after_idx;
            }
        }
        return index;
    }
    index
}

/// Skip string, char literal, Rust lifetime, or comment at `index` (matching `contract-proof.ts`).
pub(super) fn skip_literal_or_comment(
    text: &str,
    index: usize,
    nested_block_comments: bool,
    rust_raw_strings: bool,
) -> usize {
    let bytes = text.as_bytes();
    let Some(&b) = bytes.get(index) else {
        return index;
    };
    if rust_raw_strings && b == b'r' && matches!(bytes.get(index + 1), Some(b'"' | b'#')) {
        let mut hashes = 0usize;
        let mut j = index + 1;
        while bytes.get(j) == Some(&b'#') {
            hashes += 1;
            j += 1;
        }
        if bytes.get(j) == Some(&b'"') {
            j += 1;
            let closing = format!("\"{}", "#".repeat(hashes));
            return match text[j..].find(&closing) {
                Some(rel) => j + rel + closing.len(),
                None => text.len(),
            };
        }
    }
    if b == b'"' || b == b'`' {
        let mut i = index + 1;
        while let Some((ch, len)) = char_at(text, i) {
            if ch == '\\' {
                i += len;
                if let Some((_esc, elen)) = char_at(text, i) {
                    i += elen;
                }
                continue;
            }
            if ch as u32 == b as u32 {
                return i + len;
            }
            i += len;
        }
        return text.len();
    }
    if b == b'\'' {
        return skip_char_or_lifetime(text, index);
    }
    if b == b'/' && bytes.get(index + 1) == Some(&b'/') {
        return match text[index + 2..].find('\n') {
            Some(rel) => index + 2 + rel + 1,
            None => text.len(),
        };
    }
    if b == b'/' && bytes.get(index + 1) == Some(&b'*') {
        if nested_block_comments {
            let mut depth = 1usize;
            let mut i = index + 2;
            while i < bytes.len() && depth > 0 {
                if bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'*') {
                    depth += 1;
                    i += 2;
                    continue;
                }
                if bytes[i] == b'*' && bytes.get(i + 1) == Some(&b'/') {
                    depth -= 1;
                    i += 2;
                    continue;
                }
                if let Some((_ch, len)) = char_at(text, i) {
                    i += len;
                } else {
                    break;
                }
            }
            return i;
        }
        return match text[index + 2..].find("*/") {
            Some(rel) => index + 2 + rel + 2,
            None => text.len(),
        };
    }
    index
}

pub(super) fn skip_balanced(
    text: &str,
    start: usize,
    open: u8,
    close: u8,
    nested_comments: bool,
    raw_strings: bool,
) -> Option<usize> {
    let bytes = text.as_bytes();
    if bytes.get(start) != Some(&open) {
        return Some(start);
    }
    let mut depth = 1usize;
    let mut i = start + 1;
    while i < bytes.len() && depth > 0 {
        let after_lit = skip_literal_or_comment(text, i, nested_comments, raw_strings);
        if after_lit > i {
            i = after_lit;
            continue;
        }
        let Some((ch, len)) = char_at(text, i) else {
            break;
        };
        let b = ch as u32;
        if b == open as u32 {
            depth += 1;
        } else if b == close as u32 {
            // Do not let `=>` or `->` close an angle-bracket generic list.
            if close == b'>' && matches!(prev_ascii_byte(text, i), Some(b'=' | b'-')) {
                i += len;
                continue;
            }
            depth -= 1;
        }
        i += len;
    }
    if depth == 0 { Some(i) } else { None }
}

pub(super) fn skip_whitespace_and_comments(
    text: &str,
    start: usize,
    nested_comments: bool,
    raw_strings: bool,
) -> usize {
    let bytes = text.as_bytes();
    let mut i = start;
    while i < bytes.len() {
        while let Some((ch, len)) = char_at(text, i) {
            if ch.is_whitespace() {
                i += len;
            } else {
                break;
            }
        }
        if bytes.get(i) == Some(&b'/') && matches!(bytes.get(i + 1), Some(b'/' | b'*')) {
            let next = skip_literal_or_comment(text, i, nested_comments, raw_strings);
            if next > i {
                i = next;
                continue;
            }
        }
        break;
    }
    i
}
