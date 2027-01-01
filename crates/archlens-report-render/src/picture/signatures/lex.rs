use archlens_core::js::js_trim;

pub(super) fn skip_quoted_or_lifetime(text: &[char], index: usize) -> usize {
    let ch = text[index];
    if ch == '"' || ch == '`' {
        let mut i = index + 1;
        while i < text.len() {
            if text[i] == '\\' {
                i += 2;
                continue;
            }
            if text[i] == ch {
                return i + 1;
            }
            i += 1;
        }
        return text.len();
    }
    if ch == '\'' {
        let Some(&next) = text.get(index + 1) else {
            return index;
        };
        if next == '\\' {
            let mut i = index + 2;
            if i < text.len() {
                i += 1;
            }
            while i < text.len() && text[i] != '\'' && text[i] != '\n' {
                i += 1;
            }
            return if text.get(i) == Some(&'\'') {
                i + 1
            } else {
                index + 1
            };
        }
        // A character outside the BMP is two units to JavaScript, so it never closes here.
        if next != '\''
            && next != '\n'
            && next.len_utf16() == 1
            && text.get(index + 2) == Some(&'\'')
        {
            return index + 3;
        }
        if next.is_ascii_alphabetic() || next == '_' {
            let mut j = index + 2;
            while j < text.len() && (text[j].is_ascii_alphanumeric() || text[j] == '_') {
                j += 1;
            }
            return j;
        }
    }
    index
}

/// The indices of `s` from `start` that lie outside quotes and lifetimes, with their characters.
pub(super) fn unquoted(s: &[char], start: usize) -> impl Iterator<Item = (usize, char)> + '_ {
    let mut i = start;
    std::iter::from_fn(move || {
        while i < s.len() {
            let after = skip_quoted_or_lifetime(s, i);
            if after > i {
                i = after;
                continue;
            }
            let at = i;
            i += 1;
            return Some((at, s[at]));
        }
        None
    })
}

pub(super) fn after_arrow_head(s: &[char], i: usize) -> bool {
    i > 0 && (s[i - 1] == '=' || s[i - 1] == '-')
}

pub(super) fn close_one(depth: &mut i32) {
    if *depth > 0 {
        *depth -= 1;
    }
}

pub(super) fn skip_angle_group(s: &[char], start: usize) -> Option<usize> {
    if s.get(start) != Some(&'<') {
        return None;
    }
    let (mut angle, mut paren, mut brace, mut bracket) = (0i32, 0, 0, 0);
    for (i, ch) in unquoted(s, start) {
        match ch {
            '<' => angle += 1,
            '>' if !after_arrow_head(s, i) => {
                angle -= 1;
                if angle == 0 && paren == 0 && brace == 0 && bracket == 0 {
                    return Some(i + 1);
                }
            }
            '(' => paren += 1,
            ')' => close_one(&mut paren),
            '{' => brace += 1,
            '}' => close_one(&mut brace),
            '[' => bracket += 1,
            ']' => close_one(&mut bracket),
            _ => {}
        }
    }
    None
}

pub(in crate::picture) fn find_matching_paren(s: &[char], start: usize) -> Option<usize> {
    let (mut paren, mut angle, mut brace, mut bracket) = (0i32, 0, 0, 0);
    for (i, ch) in unquoted(s, start) {
        match ch {
            '(' => paren += 1,
            ')' => {
                paren -= 1;
                if paren == 0 && angle == 0 && brace == 0 && bracket == 0 {
                    return Some(i);
                }
            }
            '<' => angle += 1,
            '>' if !after_arrow_head(s, i) => close_one(&mut angle),
            '{' => brace += 1,
            '}' => close_one(&mut brace),
            '[' => bracket += 1,
            ']' => close_one(&mut bracket),
            _ => {}
        }
    }
    None
}

pub(super) fn collect(chars: &[char]) -> String {
    chars.iter().collect()
}

pub(super) fn trimmed(chars: &[char]) -> String {
    js_trim(&collect(chars)).to_string()
}

pub(super) fn split_top_level(raw: &str, sep: char) -> Vec<String> {
    let s: Vec<char> = raw.chars().collect();
    let mut out = Vec::new();
    let (mut paren, mut angle, mut brace, mut bracket) = (0i32, 0, 0, 0);
    let mut start = 0;
    for (i, ch) in unquoted(&s, 0) {
        match ch {
            '(' => paren += 1,
            ')' if paren > 0 => paren -= 1,
            '<' => angle += 1,
            '>' if angle > 0 && !after_arrow_head(&s, i) => angle -= 1,
            '{' => brace += 1,
            '}' if brace > 0 => brace -= 1,
            '[' => bracket += 1,
            ']' if bracket > 0 => bracket -= 1,
            _ if ch == sep && paren == 0 && angle == 0 && brace == 0 && bracket == 0 => {
                out.push(trimmed(&s[start..i]));
                start = i + 1;
            }
            _ => {}
        }
    }
    let tail = trimmed(&s[start..]);
    if !tail.is_empty() {
        out.push(tail);
    }
    out
}
