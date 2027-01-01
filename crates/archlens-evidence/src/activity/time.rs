//! ISO-8601 / RFC 3339 timestamp comparison for commit dates.

use std::cmp::Ordering;

fn digits(s: &str) -> Option<i64> {
    s.bytes()
        .all(|b| b.is_ascii_digit())
        .then(|| s.parse().ok())
        .flatten()
}

fn parse_ts(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if !s.is_ascii()
        || b.len() < 20
        || b[4] != b'-'
        || b[7] != b'-'
        || !matches!(b[10], b'T' | b' ')
        || b[13] != b':'
        || b[16] != b':'
    {
        return None;
    }
    let (y, m, d) = (digits(&s[0..4])?, digits(&s[5..7])?, digits(&s[8..10])?);
    let (h, min, sec) = (
        digits(&s[11..13])?,
        digits(&s[14..16])?,
        digits(&s[17..19])?,
    );
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) || h > 23 || min > 59 || sec > 60 {
        return None;
    }
    let mut rest = &s[19..];
    if let Some(after) = rest.strip_prefix('.') {
        let trimmed = after.trim_start_matches(|c: char| c.is_ascii_digit());
        if trimmed.len() == after.len() {
            return None;
        }
        rest = trimmed;
    }
    let offset = match rest.strip_prefix(' ').unwrap_or(rest).as_bytes() {
        [b'Z' | b'z'] => 0,
        [sign @ (b'+' | b'-'), h0, h1, b':', m0, m1] | [sign @ (b'+' | b'-'), h0, h1, m0, m1] => {
            let hh = digits(std::str::from_utf8(&[*h0, *h1]).ok()?)?;
            let mm = digits(std::str::from_utf8(&[*m0, *m1]).ok()?)?;
            if hh > 23 || mm > 59 {
                return None;
            }
            let secs = hh * 3600 + mm * 60;
            if *sign == b'-' { -secs } else { secs }
        }
        _ => return None,
    };
    let yy = y - i64::from(m <= 2);
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let yoe = yy.rem_euclid(400);
    let days =
        yy.div_euclid(400) * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + (153 * mp + 2) / 5 + d
            - 719_469;
    Some(days * 86_400 + h * 3600 + min * 60 + sec - offset)
}

pub(super) fn cmp_dates(a: &str, b: &str) -> Ordering {
    match (parse_ts(a), parse_ts(b)) {
        (Some(ta), Some(tb)) => ta.cmp(&tb),
        _ => a.cmp(b),
    }
}
