//! Helpers for classifying Rust llvm-cov symbols and finding Rust function body starts.

const CLOSURE_MARKERS: [&str; 6] = [
    "{{closure}}",
    "{{coroutine}}",
    "{{generator}}",
    "$u7b$$u7b$closure$u7d$$u7d$",
    "$u7b$$u7b$coroutine$u7d$$u7d$",
    "$u7b$$u7b$generator$u7d$$u7d$",
];

fn skip_opt_disambiguator(s: &[u8]) -> Option<&[u8]> {
    let Some(mut cur) = s.strip_prefix(b"s") else {
        return Some(s);
    };
    while let Some(&b) = cur.first() {
        cur = &cur[1..];
        if b == b'_' {
            return Some(cur);
        }
        if !b.is_ascii_alphanumeric() {
            return None;
        }
    }
    None
}

// Inspect only the item's own v0 path chain (never generic type arguments or identifiers)
// so `call_it::<main::{{closure}}>` and `fn ENCODE()` stay normal functions.
fn v0_path_has_closure(s: &[u8]) -> bool {
    let mut cur = s;
    loop {
        let Some((&tag, rest)) = cur.split_first() else {
            return false;
        };
        match tag {
            b'N' => {
                let Some((&ns, next)) = rest.split_first() else {
                    return false;
                };
                if ns == b'C' {
                    return true;
                }
                cur = next;
            }
            b'I' => cur = rest,
            b'M' | b'X' => {
                let Some(next) = skip_opt_disambiguator(rest) else {
                    return false;
                };
                cur = next;
            }
            _ => return false,
        }
    }
}

pub(super) fn is_rust_closure_or_coroutine(name: &str) -> bool {
    if CLOSURE_MARKERS.iter().any(|marker| name.contains(marker)) {
        return true;
    }
    let Some(rest) = name
        .strip_prefix("__R")
        .or_else(|| name.strip_prefix("_R"))
        .map(str::as_bytes)
    else {
        return false;
    };
    let Some(pos) = rest.iter().position(|b| !b.is_ascii_digit()) else {
        return false;
    };
    v0_path_has_closure(&rest[pos..])
}

/// Returns the 1-based UTF-16 position of a Rust function's body-opening `{`.
pub(super) fn find_fn_body_open(
    lines: &[&str],
    es: (u32, u32),
    ee: (u32, u32),
) -> Option<(u32, u32)> {
    let (mut paren, mut bracket, mut angle) = (0u32, 0u32, 0u32);
    let (mut block_comment, mut in_str, mut escape) = (0u32, false, false);
    let mut prev = '\0';
    for line_no in es.0..=ee.0 {
        let raw = lines.get(usize::try_from(line_no - 1).ok()?)?;
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        let mut col = 1u32;
        let mut chars = line.chars().peekable();
        while let Some(c) = chars.next() {
            let pos = (line_no, col);
            col = col.checked_add(u32::try_from(c.len_utf16()).ok()?)?;
            if pos < es {
                continue;
            }
            if pos >= ee {
                return None;
            }
            if block_comment > 0 {
                if c == '/' && chars.peek() == Some(&'*') {
                    col = col.checked_add(1)?;
                    chars.next();
                    block_comment += 1;
                } else if c == '*' && chars.peek() == Some(&'/') {
                    col = col.checked_add(1)?;
                    chars.next();
                    block_comment -= 1;
                }
                continue;
            }
            if in_str {
                if escape {
                    escape = false;
                } else if c == '\\' {
                    escape = true;
                } else if c == '"' {
                    in_str = false;
                }
                continue;
            }
            if c == '/' && chars.peek() == Some(&'/') {
                break;
            }
            if c == '/' && chars.peek() == Some(&'*') {
                col = col.checked_add(1)?;
                chars.next();
                block_comment = 1;
                continue;
            }
            match c {
                '"' => in_str = true,
                '(' => paren += 1,
                ')' => paren = paren.saturating_sub(1),
                '[' => bracket += 1,
                ']' => bracket = bracket.saturating_sub(1),
                '<' if paren == 0 && bracket == 0 => angle += 1,
                '>' if paren == 0 && bracket == 0 && prev != '-' && prev != '=' => {
                    angle = angle.saturating_sub(1);
                }
                '{' if paren == 0 && bracket == 0 && angle == 0 => return Some(pos),
                ';' if paren == 0 && bracket == 0 && angle == 0 => return None,
                _ => {}
            }
            if !c.is_whitespace() {
                prev = c;
            }
        }
        prev = if prev == '-' || prev == '=' {
            prev
        } else {
            '\0'
        };
    }
    None
}
