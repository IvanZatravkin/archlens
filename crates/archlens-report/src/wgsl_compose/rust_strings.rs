use archlens_core::{WgslComposeRule, WgslPreambleSource};
use archlens_types::is_js_space;
use archlens_types::snapshot::EngineSnapshot;
use fancy_regex::Regex;

use super::{Preamble, PreambleSegment};

pub(super) fn is_ident_byte(byte: Option<&u8>) -> bool {
    byte.is_some_and(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
}

pub(super) fn char_len(source: &str, at: usize) -> usize {
    source[at..].chars().next().map_or(1, char::len_utf8)
}

/// The end of the block comment opening at `start`.
fn block_comment_end(bytes: &[u8], start: usize) -> usize {
    let mut depth = 1;
    let mut i = start + 2;
    while i < bytes.len() && depth > 0 {
        if bytes[i..].starts_with(b"/*") {
            depth += 1;
            i += 2;
        } else if bytes[i..].starts_with(b"*/") {
            depth -= 1;
            i += 2;
        } else {
            i += 1;
        }
    }
    i
}

fn comment_end(bytes: &[u8], start: usize) -> Option<usize> {
    if bytes[start..].starts_with(b"//") {
        let line = bytes[start..].iter().position(|byte| *byte == b'\n');
        Some(line.map_or(bytes.len(), |offset| start + offset))
    } else if bytes[start..].starts_with(b"/*") {
        Some(block_comment_end(bytes, start))
    } else {
        None
    }
}

pub(super) fn skip_ws_and_comments(source: &str, mut i: usize) -> usize {
    while let Some(ch) = source.get(i..).and_then(|rest| rest.chars().next()) {
        if is_js_space(ch) {
            i += ch.len_utf8();
        } else if let Some(end) = comment_end(source.as_bytes(), i) {
            i = end;
        } else {
            break;
        }
    }
    i
}

/// `parseRawStringLiteral`: `None` when `start` opens no raw string.
fn raw_string(source: &str, start: usize) -> Option<Result<(&str, usize), String>> {
    let after_r = source.get(start..)?.strip_prefix('r')?;
    let unhashed = after_r.trim_start_matches('#');
    let hashes = after_r.len() - unhashed.len();
    unhashed.strip_prefix('"')?;
    let content = start + 1 + hashes + 1;
    let closing = format!("\"{}", "#".repeat(hashes));
    Some(match source[content..].find(&closing) {
        Some(offset) => Ok((
            &source[content..content + offset],
            content + offset + closing.len(),
        )),
        None => Err("Unterminated Rust raw string literal".to_owned()),
    })
}

fn standard_string(source: &str, start: usize, name: &str) -> Result<(String, usize), String> {
    let mut out = String::new();
    let mut chars = source[start + 1..].char_indices().peekable();
    while let Some((offset, ch)) = chars.next() {
        if ch == '"' {
            return Ok((out, start + 1 + offset + 1));
        }
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        let Some((offset, escape)) = chars.next() else {
            return Err(format!("Unterminated escape in Rust string const {name}"));
        };
        let after = &source[start + 1 + offset + escape.len_utf8()..];
        match escape {
            'n' => out.push('\n'),
            'r' => out.push('\r'),
            't' => out.push('\t'),
            '"' | '\'' | '\\' => out.push(escape),
            '0' => out.push('\0'),
            '\r' | '\n' => {
                if escape == '\r' {
                    chars.next_if(|(_, next)| *next == '\n');
                }
                while chars
                    .next_if(|(_, next)| matches!(next, ' ' | '\t'))
                    .is_some()
                {}
            }
            'x' => {
                let hex = after
                    .get(..2)
                    .filter(|hex| hex.bytes().all(|byte| byte.is_ascii_hexdigit()))
                    .and_then(|hex| Some((hex, u8::from_str_radix(hex, 16).ok()?)));
                let Some((hex, code)) = hex else {
                    return Err(format!("Invalid \\x escape in Rust string const {name}"));
                };
                if code > 0x7f {
                    return Err(format!(
                        "Non-ASCII \\x{hex} escape in Rust string const {name}"
                    ));
                }
                out.push(char::from(code));
                chars.next();
                chars.next();
            }
            'u' => {
                let Some(body) = after.strip_prefix('{') else {
                    return Err(format!("Invalid \\u escape in Rust string const {name}"));
                };
                let Some(close) = body.find('}') else {
                    return Err(format!(
                        "Unterminated \\u{{...}} escape in Rust string const {name}"
                    ));
                };
                let hex = body[..close].replace('_', "");
                if hex.is_empty() || hex.len() > 6 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err(format!(
                        "Invalid \\u{{{hex}}} escape in Rust string const {name}"
                    ));
                }
                let scalar = u32::from_str_radix(&hex, 16).ok().and_then(char::from_u32);
                let Some(scalar) = scalar else {
                    return Err(format!(
                        "Invalid Unicode scalar \\u{{{hex}}} in Rust string const {name}"
                    ));
                };
                out.push(scalar);
                for _ in 0..body[..=close].chars().count() + 1 {
                    chars.next();
                }
            }
            other => {
                return Err(format!(
                    "Unsupported escape \\{other} in Rust string const {name}"
                ));
            }
        }
    }
    Err(format!("Unterminated Rust string literal for const {name}"))
}

fn skip_string(bytes: &[u8], start: usize) -> usize {
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => return i + 1,
            b'\\' => i += 2,
            _ => i += 1,
        }
    }
    bytes.len()
}

fn skip_char_or_lifetime(source: &str, start: usize) -> usize {
    let bytes = source.as_bytes();
    let Some(&next) = bytes.get(start + 1) else {
        return start + 1;
    };
    if next == b'\\' {
        let pos = start + 2;
        if pos < bytes.len() {
            if bytes[pos..].starts_with(b"u{") {
                if let Some(close) = source.get(pos + 2..).and_then(|rest| rest.find('}'))
                    && bytes.get(pos + 2 + close + 1) == Some(&b'\'')
                {
                    return pos + 2 + close + 2;
                }
            } else if bytes[pos] == b'x' && bytes.get(pos + 3) == Some(&b'\'') {
                return pos + 4;
            } else {
                let after = pos + char_len(source, pos);
                if bytes.get(after) == Some(&b'\'') {
                    return after + 1;
                }
            }
        }
        return start + 1;
    }
    let Some(ch) = source[start + 1..].chars().next() else {
        return start + 1;
    };
    let after = start + 1 + ch.len_utf8();
    // `source[start + 2]` is one UTF-16 unit, so an astral character is never a literal.
    if !matches!(ch, '\'' | '\n' | '\r') && ch.len_utf16() == 1 && bytes.get(after) == Some(&b'\'')
    {
        return after + 1;
    }
    start + 1
}

// @topic wgsl-shader-analysis
/// The text of a Rust string constant, or why it could not be read. Lexical only: expressions,
/// macros, missing and repeated definitions fail.
pub fn extract_rust_string_const(source: &str, const_name: &str) -> Result<String, String> {
    let valid = const_name
        .bytes()
        .next()
        .is_some_and(|byte| byte.is_ascii_alphabetic() || byte == b'_')
        && const_name.bytes().all(|byte| is_ident_byte(Some(&byte)));
    if !valid {
        return Err(format!("Invalid Rust constant name \"{const_name}\""));
    }
    let declaration = Regex::new(
        r"^(?:pub(?:[\s\x{FEFF}]*\([^)]*\))?[\s\x{FEFF}]+)?const[\s\x{FEFF}]+([A-Za-z_][A-Za-z0-9_]*)[\s\x{FEFF}]*:[\s\x{FEFF}]*&(?:'[A-Za-z_][A-Za-z0-9_]*[\s\x{FEFF}]+)?str[\s\x{FEFF}]*=",
    )
    .map_err(|error| error.to_string())?;
    let bytes = source.as_bytes();
    let mut matches: Vec<Result<String, String>> = Vec::new();
    let mut i = 0;
    let terminated = |next: usize, text: String| {
        if bytes.get(skip_ws_and_comments(source, next)) == Some(&b';') {
            Ok(text)
        } else {
            Err(format!(
                "Rust const {const_name} must terminate with ';' after string literal"
            ))
        }
    };
    let not_literal = || {
        Err(format!(
            "Rust const {const_name} must be a plain or raw string literal"
        ))
    };
    while i < bytes.len() {
        let byte = bytes[i];
        if let Some(end) = comment_end(bytes, i) {
            i = end;
            continue;
        }
        if byte == b'"' {
            i = skip_string(bytes, i);
            continue;
        }
        if byte == b'\'' {
            i = skip_char_or_lifetime(source, i);
            continue;
        }
        let previous = |back: usize| i.checked_sub(back).and_then(|at| bytes.get(at));
        if byte == b'r'
            && (!is_ident_byte(previous(1))
                || (matches!(previous(1), Some(b'b' | b'c')) && !is_ident_byte(previous(2))))
            && let Some(raw) = raw_string(source, i)
        {
            i = raw.map_or(bytes.len(), |(_, next)| next);
            continue;
        }
        if (byte == b'p' || byte == b'c')
            && !is_ident_byte(previous(1))
            && let Ok(Some(found)) = declaration.captures(&source[i..])
            && found.get(1).is_some_and(|name| name.as_str() == const_name)
        {
            let declared_end = i + found.get(0).map_or(0, |whole| whole.end());
            let value = skip_ws_and_comments(source, declared_end);
            match bytes.get(value) {
                Some(b'r') => match raw_string(source, value) {
                    None => {
                        matches.push(not_literal());
                        i = value + 1;
                    }
                    Some(Err(reason)) => {
                        matches.push(Err(reason));
                        i = bytes.len();
                    }
                    Some(Ok((text, next))) => {
                        matches.push(terminated(next, text.to_owned()));
                        i = next;
                    }
                },
                Some(b'"') => match standard_string(source, value, const_name) {
                    Err(reason) => {
                        matches.push(Err(reason));
                        i = skip_string(bytes, value);
                    }
                    Ok((text, next)) => {
                        matches.push(terminated(next, text));
                        i = next;
                    }
                },
                _ => {
                    matches.push(not_literal());
                    i = declared_end;
                }
            }
            continue;
        }
        i += char_len(source, i);
    }
    match matches.len() {
        0 => Err(format!("Rust string const {const_name} not found")),
        1 => matches.swap_remove(0),
        count => Err(format!(
            "Rust string const {const_name} has {count} definitions; expected 1"
        )),
    }
}

pub(super) fn resolve_preamble(
    snapshot: &EngineSnapshot,
    rule: &WgslComposeRule,
) -> Result<Preamble, String> {
    let mut preamble = Preamble {
        text: String::new(),
        lines: 0,
        segments: Vec::new(),
    };
    for entry in &rule.preamble {
        let (file, rust_const) = match entry {
            WgslPreambleSource::File(file) => (file, None),
            WgslPreambleSource::Constant { file, rust_const } => (file, rust_const.as_deref()),
        };
        let desc = match rust_const.filter(|name| !name.is_empty()) {
            Some(name) => format!("{file}::{name}"),
            None => file.clone(),
        };
        let Some(text) = snapshot.files.get(file) else {
            return Err(format!(
                "WGSL preamble {desc} unavailable in captured snapshot"
            ));
        };
        let mut fragment = match rust_const {
            Some(name) => extract_rust_string_const(text, name)
                .map_err(|reason| format!("WGSL preamble {desc} invalid: {reason}"))?,
            None => text.clone(),
        };
        if !fragment.is_empty() && !fragment.ends_with('\n') {
            fragment.push('\n');
        }
        let lines = fragment.matches('\n').count() as u64;
        if lines > 0 {
            preamble.segments.push(PreambleSegment {
                desc,
                start_line: preamble.lines + 1,
                end_line: preamble.lines + lines,
            });
            preamble.lines += lines;
        }
        preamble.text.push_str(&fragment);
    }
    Ok(preamble)
}
