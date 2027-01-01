//! Regex patterns that users write, run as JavaScript runs `new RegExp(source)`: without the `u`
//! flag, on UTF-16 units. `regress` matches them and refuses what is not a pattern; the few forms
//! that it answers differently from JavaScript are refused before they reach it.

#[cfg(test)]
mod tests;

#[derive(Clone, Debug)]
pub struct UserPattern(regress::Regex);

impl UserPattern {
    /// The error says why the pattern cannot be used.
    pub fn new(source: &str) -> Result<Self, String> {
        if let Some(reason) = unsupported(source) {
            return Err(reason.to_string());
        }
        let units = source.encode_utf16().map(u32::from);
        regress::Regex::from_unicode(units, regress::Flags::default())
            .map(Self)
            .map_err(|error| error.to_string())
    }

    /// `regex.test(text)`. There is no backtracking limit, as in JavaScript.
    pub fn is_match(&self, text: &str) -> bool {
        let units: Vec<u16> = text.encode_utf16().collect();
        self.0.find_from_ucs2(&units, 0).next().is_some()
    }
}

/// The forms that `regress` reads differently: it takes a quantifier after `\b` or `\B`, which
/// JavaScript refuses, and reads the other three in its own way.
fn unsupported(source: &str) -> Option<&'static str> {
    let mut chars = source.char_indices();
    let mut in_class = false;
    while let Some((i, c)) = chars.next() {
        let rest = &source[i..];
        match c {
            '\\' => {
                if !in_class
                    && (rest.starts_with("\\b") || rest.starts_with("\\B"))
                    && starts_quantifier(&rest[2..])
                {
                    return Some("Nothing to repeat");
                }
                if rest.starts_with("\\u{") {
                    return Some("\\u{…} is not supported: write the character itself");
                }
                if escapes_surrogate(rest) {
                    return Some(
                        "escapes from \\uD800 to \\uDFFF are not supported: write the character \
                         itself",
                    );
                }
                chars.next();
            }
            '[' => in_class = true,
            ']' => in_class = false,
            '(' if !in_class
                && ["(?i", "(?m", "(?s", "(?-"]
                    .iter()
                    .any(|flags| rest.starts_with(flags)) =>
            {
                return Some("inline flags such as (?i:…) are not supported");
            }
            _ => {}
        }
    }
    None
}

/// Whether `rest` starts with `*`, `+`, `?`, `{n}`, `{n,}` or `{n,m}`; any other `{` is a
/// character.
fn starts_quantifier(rest: &str) -> bool {
    let digits = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit());
    rest.starts_with(['*', '+', '?'])
        || rest
            .strip_prefix('{')
            .and_then(|rest| rest.split_once('}'))
            .is_some_and(|(counts, _)| {
                let (min, max) = counts.split_once(',').unwrap_or((counts, ""));
                !min.is_empty() && digits(min) && digits(max)
            })
}

/// Whether `rest` starts with `\uD800` to `\uDFFF`.
fn escapes_surrogate(rest: &str) -> bool {
    rest.strip_prefix("\\u")
        .and_then(|hex| hex.get(..4))
        .and_then(|hex| u32::from_str_radix(hex, 16).ok())
        .is_some_and(|unit| (0xD800..0xE000).contains(&unit))
}
