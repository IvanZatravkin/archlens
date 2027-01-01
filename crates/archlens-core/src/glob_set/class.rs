//! `[…]` in a path pattern, following `brace-expressions.js` of minimatch (BlueOak-1.0.0,
//! <https://blueoakcouncil.org/license/1.0.0>).

use crate::js::is_js_space;

pub(super) struct ParsedClass {
    pub(super) source: String,
    pub(super) unicode: bool,
    /// Characters of the pattern consumed.
    pub(super) length: usize,
    pub(super) magic: bool,
    /// A character read as part of the class is beyond U+FFFF, whether or not `source` still holds it.
    pub(super) beyond_u_ffff: bool,
}

/// Name, translation, whether it needs the `u` flag, whether it is negated.
const POSIX_CLASSES: [(&str, &str, bool, bool); 14] = [
    ("[:alnum:]", r"\p{L}\p{Nl}\p{Nd}", true, false),
    ("[:alpha:]", r"\p{L}\p{Nl}", true, false),
    ("[:ascii:]", r"\x00-\x7f", false, false),
    ("[:blank:]", r"\p{Zs}\t", true, false),
    ("[:cntrl:]", r"\p{Cc}", true, false),
    ("[:digit:]", r"\p{Nd}", true, false),
    ("[:graph:]", r"\p{Z}\p{C}", true, true),
    ("[:lower:]", r"\p{Ll}", true, false),
    ("[:print:]", r"\p{C}", true, false),
    ("[:punct:]", r"\p{P}", true, false),
    ("[:space:]", r"\p{Z}\t\r\n\v\f", true, false),
    ("[:upper:]", r"\p{Lu}", true, false),
    ("[:word:]", r"\p{L}\p{Nl}\p{Nd}\p{Pc}", true, false),
    ("[:xdigit:]", "A-Fa-f0-9", false, false),
];

fn class_escape(c: char, out: &mut String) {
    if "[]\\-".contains(c) {
        out.push('\\');
    }
    out.push(c);
}

/// The class that starts with the `[` at `start`; `None` when it is not closed.
pub(super) fn parse_class(chars: &[char], start: usize) -> Option<ParsedClass> {
    // A class that can match nothing poisons the rest of the segment.
    let beyond = |stop: usize| chars[start..stop].iter().any(|&c| c > '\u{ffff}');
    let nothing = |stop: usize| ParsedClass {
        beyond_u_ffff: beyond(stop),
        source: "$.".to_string(),
        unicode: false,
        length: chars.len() - start,
        magic: true,
    };
    let (mut ranges, mut negated_ranges): (Vec<String>, String) = (Vec::new(), String::new());
    let mut i = start + 1;
    let (mut saw_start, mut unicode, mut escaping, mut negate) = (false, false, false, false);
    let mut range_start = None;
    let mut end = None;
    'chars: while i < chars.len() {
        let c = chars[i];
        if (c == '!' || c == '^') && i == start + 1 {
            negate = true;
            i += 1;
            continue;
        }
        if c == ']' && saw_start && !escaping {
            end = Some(i + 1);
            break;
        }
        saw_start = true;
        if c == '\\' && !escaping {
            escaping = true;
            i += 1;
            continue;
        }
        if c == '[' && !escaping {
            for (name, translation, needs_unicode, negated) in POSIX_CLASSES {
                if name
                    .chars()
                    .enumerate()
                    .all(|(k, n)| chars.get(i + k) == Some(&n))
                {
                    if range_start.is_some() {
                        return Some(nothing(i));
                    }
                    i += name.len();
                    if negated {
                        negated_ranges.push_str(translation);
                    } else {
                        ranges.push(translation.to_string());
                    }
                    unicode |= needs_unicode;
                    continue 'chars;
                }
            }
        }
        escaping = false;
        let mut piece = String::new();
        if let Some(first) = range_start.take() {
            // A range out of order is dropped.
            if c > first {
                class_escape(first, &mut piece);
                piece.push('-');
                class_escape(c, &mut piece);
            } else if c == first {
                class_escape(c, &mut piece);
            }
            if !piece.is_empty() {
                ranges.push(piece);
            }
            i += 1;
        } else if chars.get(i + 1) == Some(&'-') && chars.get(i + 2) == Some(&']') {
            class_escape(c, &mut piece);
            class_escape('-', &mut piece);
            ranges.push(piece);
            i += 2;
        } else if chars.get(i + 1) == Some(&'-') {
            range_start = Some(c);
            i += 2;
        } else {
            class_escape(c, &mut piece);
            ranges.push(piece);
            i += 1;
        }
    }
    let end = end?;
    if ranges.is_empty() && negated_ranges.is_empty() {
        return Some(nothing(end));
    }
    let length = end - start;
    // A class of one character is that character: `[*]` is how a wildcard is written literally.
    if negated_ranges.is_empty() && ranges.len() == 1 && !negate {
        let mut single = ranges[0].chars();
        let character = match (single.next(), single.next(), single.next()) {
            (Some(c), None, _) | (Some('\\'), Some(c), None) => Some(c),
            _ => None,
        };
        if let Some(c) = character {
            let mut source = String::new();
            escape_into(c, &mut source);
            return Some(ParsedClass {
                beyond_u_ffff: beyond(end),
                source,
                unicode: false,
                length,
                magic: false,
            });
        }
    }
    let positive = format!("[{}{}]", if negate { "^" } else { "" }, ranges.concat());
    let negative = format!("[{}{negated_ranges}]", if negate { "" } else { "^" });
    let source = match (ranges.is_empty(), negated_ranges.is_empty()) {
        (false, false) => format!("({positive}|{negative})"),
        (false, true) => positive,
        _ => negative,
    };
    Some(ParsedClass {
        beyond_u_ffff: beyond(end),
        source,
        unicode,
        length,
        magic: true,
    })
}

/// `regExpEscape` of one character.
pub(super) fn escape_into(c: char, out: &mut String) {
    if "-[]{}()*+?.,\\^$|#".contains(c) || is_js_space(c) {
        out.push('\\');
    }
    out.push(c);
}
