//! Scanning text by UTF-16 unit, as JavaScript indexes strings.

use archlens_types::is_js_space;
use regex::Regex;

/// Advances past a literal or comment at an index, or returns the index if none starts there.
pub type Skip = fn(&[u16], usize) -> usize;

/// JavaScript's `\s`, for use inside a pattern.
const SPACE: &str = r"[\s\x{FEFF}--\x{85}]";

// @topic utf16-text-slicing
/// Compiles a constant pattern in which `{s}` stands for JavaScript's `\s`.
pub fn pattern(source: &str) -> Regex {
    Regex::new(&source.replace("{s}", SPACE)).expect("constant pattern")
}

// @topic utf16-text-slicing
pub fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

// @topic utf16-text-slicing
pub fn string(text: &[u16]) -> String {
    String::from_utf16_lossy(text)
}

// @topic utf16-text-slicing
/// `text[index]`; a surrogate half reads as U+FFFD.
pub fn at(text: &[u16], index: usize) -> Option<char> {
    text.get(index)
        .map(|&unit| char::from_u32(unit.into()).unwrap_or('\u{FFFD}'))
}

// @topic utf16-text-slicing
/// `text.trim()`.
pub fn trim(mut text: &[u16]) -> &[u16] {
    while at(text, 0).is_some_and(is_js_space) {
        text = &text[1..];
    }
    while !text.is_empty() && at(text, text.len() - 1).is_some_and(is_js_space) {
        text = &text[..text.len() - 1];
    }
    text
}

// @topic utf16-text-slicing
/// `text.startsWith(prefix, index)`.
pub fn starts_with(text: &[u16], index: usize, prefix: &str) -> bool {
    text.get(index..).is_some_and(|rest| {
        let mut rest = rest.iter();
        prefix.encode_utf16().all(|unit| rest.next() == Some(&unit))
    })
}

// @topic utf16-text-slicing
/// The first index from `from` where `needle` starts.
pub fn find(text: &[u16], from: usize, needle: &str) -> Option<usize> {
    (from..text.len()).find(|&i| starts_with(text, i, needle))
}

// @topic utf16-text-slicing
/// The first index from `index` whose character `keep` refuses.
pub fn run_end(text: &[u16], mut index: usize, keep: impl Fn(char) -> bool) -> usize {
    while at(text, index).is_some_and(&keep) {
        index += 1;
    }
    index
}

// @topic utf16-text-slicing
/// The part of a `'` literal or lifetime both literal skippers treat alike.
pub fn skip_quote(text: &[u16], index: usize) -> usize {
    let next = at(text, index + 1);
    if next == Some('\\') {
        let mut i = index + 2;
        if i < text.len() {
            i += 1;
        }
        while at(text, i).is_some_and(|c| c != '\'' && c != '\n') {
            i += 1;
        }
        return if at(text, i) == Some('\'') {
            i + 1
        } else {
            index
        };
    }
    let Some(next) = next else { return index };
    if next != '\'' && next != '\n' && at(text, index + 2) == Some('\'') {
        return index + 3;
    }
    if next.is_ascii_alphabetic() || next == '_' {
        let close = find(text, index + 1, "'");
        let newline = find(text, index + 1, "\n");
        if let Some(close) = close
            && newline.is_none_or(|newline| close < newline)
            && !at(text, close + 1).is_some_and(|c| c.is_ascii_alphanumeric() || c == '_')
        {
            return close + 1;
        }
    }
    index
}

// @topic utf16-text-slicing
/// The index after a `"` or `` ` `` literal opening at `index`.
pub fn skip_string(text: &[u16], index: usize) -> usize {
    let quote = at(text, index);
    let mut i = index + 1;
    while i < text.len() {
        if at(text, i) == Some('\\') {
            i += 2;
            continue;
        }
        if at(text, i) == quote {
            return i + 1;
        }
        i += 1;
    }
    text.len()
}

// @topic utf16-text-slicing
/// `skipLiteralOrComment` of `contract-proof.ts`.
pub fn skip_literal_or_comment(text: &[u16], index: usize) -> usize {
    match (at(text, index), at(text, index + 1)) {
        (Some('"' | '`'), _) => skip_string(text, index),
        (Some('\''), _) => skip_quote(text, index),
        (Some('/'), Some('/')) => find(text, index + 2, "\n").map_or(text.len(), |nl| nl + 1),
        (Some('/'), Some('*')) => find(text, index + 2, "*/").map_or(text.len(), |end| end + 2),
        _ => index,
    }
}

// @topic utf16-text-slicing
/// The first index from `start` that is neither white space nor inside a comment `skip` passes.
pub fn skip_space_and_comments(text: &[u16], start: usize, skip: Skip) -> usize {
    let mut i = start;
    while i < text.len() {
        i = run_end(text, i, is_js_space);
        if at(text, i) == Some('/') && matches!(at(text, i + 1), Some('/' | '*')) {
            let next = skip(text, i);
            if next > i {
                i = next;
                continue;
            }
        }
        break;
    }
    i
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefixes_are_measured_in_utf16_units() {
        for (text, prefix, found) in [
            ("é.x", "é.", true),
            ("é", "é", true),
            ("𝄞.a", "𝄞.", true),
            ("ab", "abc", false),
        ] {
            assert_eq!(starts_with(&units(text), 0, prefix), found, "{text}");
        }
        assert!(!starts_with(&units("ab"), 3, ""));
        assert_eq!(find(&units("𝄞 é*/"), 0, "é*/"), Some(3));
        assert_eq!(run_end(&units("aab"), 0, |c| c == 'a'), 2);
        assert_eq!(at(&units("𝄞"), 0), Some('\u{FFFD}'));
        assert_eq!(string(&units("𝄞é")), "𝄞é");
    }

    #[test]
    fn white_space_is_javascripts() {
        assert_eq!(
            string(trim(&units("\u{feff}\u{85}x\u{85}\u{feff} "))),
            "\u{85}x\u{85}"
        );
        let space = pattern("a{s}b");
        for (text, found) in [
            ("a b", true),
            ("a\u{feff}b", true),
            ("a\u{85}b", false),
            ("a\u{a0}b", true),
        ] {
            assert_eq!(space.is_match(text), found, "{text:?}");
        }
    }

    #[test]
    fn literals_and_comments_end_where_typescript_ends_them() {
        for (text, end) in [
            (r"'\''x", 4),
            ("'a'x", 3),
            ("'é'x", 3),
            ("'𝄞'x", 0),
            ("'ab x", 0),
            (r"'\ab", 0),
            ("'ab'x", 0),
            ("'x\ny'", 0),
            (r#""a\"b"c"#, 6),
            ("`open", 5),
            ("// c\nz", 5),
            ("// open", 7),
            ("/* c */z", 7),
            ("/* open", 7),
            ("/x", 0),
            ("plain", 0),
        ] {
            assert_eq!(skip_literal_or_comment(&units(text), 0), end, "{text:?}");
        }
        for (text, end) in [
            (" \u{feff}// c\n /* d */ x", 16),
            ("  /x", 2),
            ("  \"s\"", 2),
        ] {
            let found = skip_space_and_comments(&units(text), 0, skip_literal_or_comment);
            assert_eq!(found, end, "{text:?}");
        }
    }
}
