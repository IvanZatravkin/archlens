//! JavaScript regex sources compiled for Rust with their JavaScript meaning: ASCII `\w`, `\d`
//! and `\b`, JavaScript's `\s`, `.` and line anchors. `regex` runs the sources it can express;
//! lookaround, backreferences and `\B` need `fancy_regex`, whose backtracking is bounded.

/// Backtracking steps allowed to one search. highlight.js has no limit, so reaching it is an error.
const BACKTRACK_LIMIT: usize = 10_000_000;

const WORD: &str = "0-9A-Za-z_";
const SPACE: &str = r"\u{9}-\u{D}\u{20}\u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}";
const TERMINATORS: &str = r"\u{A}\u{D}\u{2028}\u{2029}";

/// Capture groups of one match as byte ranges, group 0 first.
pub(super) type Groups = Vec<Option<(usize, usize)>>;

pub(super) struct PatternError {
    pub message: String,
    pub backtrack_limit: bool,
}

impl From<fancy_regex::Error> for PatternError {
    fn from(error: fancy_regex::Error) -> Self {
        let backtrack_limit = matches!(
            error,
            fancy_regex::Error::RuntimeError(fancy_regex::RuntimeError::BacktrackLimitExceeded)
        );
        Self {
            message: error.to_string(),
            backtrack_limit,
        }
    }
}

pub(super) enum Pattern {
    Plain(regex::Regex),
    /// The filter matches wherever the source can, and more; it skips the backtracking engine
    /// over text that cannot match.
    Fancy(Option<regex::Regex>, fancy_regex::Regex),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Flavor {
    /// `regex` syntax; fails on what only a backtracking engine can express.
    Exact,
    /// `regex` syntax without lookarounds, `\B` and backreference equality.
    Filter,
    Backtracking,
}

impl Pattern {
    /// `exact_lines` asks for anchors that also see U+2028 and U+2029 as line ends.
    pub fn new(
        source: &str,
        ignore_case: bool,
        unicode: bool,
        exact_lines: bool,
    ) -> Result<Self, String> {
        // highlight.js's "always matches" default; no Rust engine needs to run it.
        let source = source.replace(r"\B|\b", "");
        let flags = if ignore_case { "(?i)" } else { "" };
        let anchored = source.contains('^') || source.contains('$');
        // The faster anchors do not see U+2028 and U+2029.
        let fast_anchors = !(exact_lines && anchored);
        let compile = |rust: String| {
            regex::Regex::new(&format!("{flags}{rust}")).map_err(|error| error.to_string())
        };
        if fast_anchors && let Some(rust) = translate(&source, unicode, Flavor::Exact) {
            return compile(rust).map(Self::Plain);
        }
        let filter = match translate(&source, unicode, Flavor::Filter) {
            Some(rust) if fast_anchors => Some(compile(rust)?),
            _ => None,
        };
        let rust = translate(&source, unicode, Flavor::Backtracking).expect("complete syntax");
        fancy_regex::RegexBuilder::new(&format!("{flags}{rust}"))
            .backtrack_limit(BACKTRACK_LIMIT)
            .build()
            .map(|re| Self::Fancy(filter, re))
            .map_err(|error| error.to_string())
    }

    /// The first match starting at or after `from`, seeing the text before it as context.
    pub fn find(&self, text: &str, from: usize) -> Result<Option<(usize, usize)>, PatternError> {
        match self {
            Self::Plain(re) => Ok(re.find_at(text, from).map(|m| (m.start(), m.end()))),
            Self::Fancy(filter, re) => {
                let from = match filter {
                    Some(filter) => match filter.find_at(text, from) {
                        Some(candidate) => candidate.start(),
                        None => return Ok(None),
                    },
                    None => from,
                };
                re.find_from_pos(text, from)
                    .map(|found| found.map(|m| (m.start(), m.end())))
                    .map_err(PatternError::from)
            }
        }
    }

    pub fn captures(&self, text: &str, from: usize) -> Result<Groups, PatternError> {
        let range = |m: (usize, usize)| m;
        match self {
            Self::Plain(re) => Ok(re.captures_at(text, from).map_or_else(Vec::new, |c| {
                c.iter()
                    .map(|g| g.map(|m| range((m.start(), m.end()))))
                    .collect()
            })),
            Self::Fancy(_, re) => re
                .captures_from_pos(text, from)
                .map(|found| {
                    found.map_or_else(Vec::new, |c| {
                        c.iter().map(|g| g.map(|m| (m.start(), m.end()))).collect()
                    })
                })
                .map_err(PatternError::from),
        }
    }
}

fn literal(out: &mut String, c: char) {
    if c.is_ascii_alphanumeric() {
        out.push(c);
    } else {
        out.push_str(&format!(r"\u{{{:X}}}", u32::from(c)));
    }
}

/// `None` only for `Flavor::Exact`, when the source needs the backtracking engine.
fn translate(source: &str, unicode: bool, flavor: Flavor) -> Option<String> {
    let fancy = flavor == Flavor::Backtracking;
    let chars: Vec<char> = source.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        i += 1;
        match c {
            '\\' => i = escape(&chars, i, unicode, flavor, &mut out)?,
            '[' => i = class(&chars, i, unicode, &mut out),
            '.' => out.push_str(&format!("[^{TERMINATORS}]")),
            '^' if fancy => out.push_str(&format!("(?<![^{TERMINATORS}])")),
            '$' if fancy => out.push_str(&format!("(?![^{TERMINATORS}])")),
            // `\n` and `\r` each end a line, on either side of a `\r\n` pair.
            '^' => out.push_str("(?:(?m:^)|(?mR:^))"),
            '$' => out.push_str("(?:(?m:$)|(?mR:$))"),
            '(' if chars.get(i) == Some(&'?') => {
                let opener: String = chars[i..].iter().take(3).collect();
                if !opener.starts_with("?:") {
                    match flavor {
                        Flavor::Exact => return None,
                        Flavor::Filter => {
                            let end = group_end(&chars, i);
                            // The filter only supplies a start offset. It can consume a
                            // trailing positive lookahead (e.g. the '(' after a call name)
                            // without shifting anything that follows it.
                            if opener.starts_with("?=") && end == chars.len() {
                                out.push_str("(?:");
                                i += 2;
                            } else {
                                i = end;
                            }
                            continue;
                        }
                        Flavor::Backtracking => {}
                    }
                }
                let length = if opener.starts_with("?<") { 3 } else { 2 };
                out.push('(');
                out.extend(&chars[i..i + length]);
                i += length;
            }
            '(' | ')' | '|' | '*' | '+' | '?' => out.push(c),
            '{' => match quantifier_end(&chars, i) {
                Some(end) => {
                    out.push('{');
                    out.extend(&chars[i..end]);
                    i = end;
                }
                None => literal(&mut out, c),
            },
            _ => literal(&mut out, c),
        }
    }
    Some(out)
}

/// The position after the `)` that closes the group whose `(` precedes `i`.
fn group_end(chars: &[char], mut i: usize) -> usize {
    let mut depth = 1;
    let mut in_class = false;
    while depth > 0 {
        match chars[i] {
            '\\' => i += 1,
            '[' => in_class = true,
            ']' => in_class = false,
            '(' if !in_class => depth += 1,
            ')' if !in_class => depth -= 1,
            _ => {}
        }
        i += 1;
    }
    i
}

/// The position after the `}` of a `{n}`, `{n,}` or `{n,m}` quantifier whose `{` precedes `start`.
fn quantifier_end(chars: &[char], start: usize) -> Option<usize> {
    let close = start + chars[start..].iter().position(|&c| c == '}')?;
    let body: String = chars[start..close].iter().collect();
    let (low, high) = body.split_once(',').unwrap_or((&body, ""));
    let digits = |s: &str| s.chars().all(|c| c.is_ascii_digit());
    (!low.is_empty() && digits(low) && digits(high)).then_some(close + 1)
}

fn escape(
    chars: &[char],
    i: usize,
    unicode: bool,
    flavor: Flavor,
    out: &mut String,
) -> Option<usize> {
    let c = chars[i];
    let fancy = flavor == Flavor::Backtracking;
    match c {
        'b' if !fancy => out.push_str(r"(?-u:\b)"),
        'B' if flavor == Flavor::Exact => return None,
        'B' if flavor == Flavor::Filter => {}
        'b' => out.push_str(&format!(
            "(?:(?<=[{WORD}])(?![{WORD}])|(?<![{WORD}])(?=[{WORD}]))"
        )),
        'B' => out.push_str(&format!(
            "(?:(?<=[{WORD}])(?=[{WORD}])|(?<![{WORD}])(?![{WORD}]))"
        )),
        '1'..='9' => match flavor {
            Flavor::Exact => return None,
            Flavor::Filter => out.push_str("(?s:.*?)"),
            Flavor::Backtracking => out.push_str(&format!(r"(?:\{c})")),
        },
        _ => return Some(set_or_char(chars, i, unicode, out)),
    }
    Some(i + 1)
}

/// An escape that means the same inside and outside a class. `i` is the character after `\`.
fn set_or_char(chars: &[char], i: usize, unicode: bool, out: &mut String) -> usize {
    let c = chars[i];
    let hex = |start: usize, length: usize| {
        let digits: String = chars.get(start..start + length)?.iter().collect();
        u32::from_str_radix(&digits, 16)
            .ok()
            .and_then(char::from_u32)
    };
    match c {
        'd' => out.push_str("[0-9]"),
        'D' => out.push_str("[^0-9]"),
        'w' => out.push_str(&format!("[{WORD}]")),
        'W' => out.push_str(&format!("[^{WORD}]")),
        's' => out.push_str(&format!("[{SPACE}]")),
        'S' => out.push_str(&format!("[^{SPACE}]")),
        'p' | 'P' if unicode => {
            let end = i + chars[i..]
                .iter()
                .position(|&c| c == '}')
                .expect("closed property");
            out.push('\\');
            out.extend(&chars[i..=end]);
            return end + 1;
        }
        'n' => literal(out, '\n'),
        'r' => literal(out, '\r'),
        't' => literal(out, '\t'),
        'f' => literal(out, '\u{c}'),
        'v' => literal(out, '\u{b}'),
        '0' => literal(out, '\0'),
        'x' | 'u' => {
            let length = if c == 'x' { 2 } else { 4 };
            match hex(i + 1, length) {
                Some(value) => {
                    literal(out, value);
                    return i + 1 + length;
                }
                None => literal(out, c),
            }
        }
        _ => literal(out, c),
    }
    i + 1
}

/// Translates a class whose `[` precedes `i` and returns the position after its `]`.
fn class(chars: &[char], mut i: usize, unicode: bool, out: &mut String) -> usize {
    let negated = chars.get(i) == Some(&'^');
    i += usize::from(negated);
    let mut body = String::new();
    while chars[i] != ']' {
        i = member(chars, i, unicode, &mut body);
        if chars[i] == '-' && chars[i + 1] != ']' {
            body.push('-');
            i = member(chars, i + 1, unicode, &mut body);
        }
    }
    match (body.is_empty(), negated) {
        (true, true) => out.push_str("(?s:.)"),
        (true, false) => out.push_str(r"[^\u{0}-\u{10FFFF}]"),
        (false, _) => {
            out.push_str(if negated { "[^" } else { "[" });
            out.push_str(&body);
            out.push(']');
        }
    }
    i + 1
}

fn member(chars: &[char], i: usize, unicode: bool, out: &mut String) -> usize {
    match chars[i] {
        // Inside a class `\b` is the backspace character.
        '\\' if chars[i + 1] == 'b' => {
            literal(out, '\u{8}');
            i + 2
        }
        '\\' => set_or_char(chars, i + 1, unicode, out),
        c => {
            literal(out, c);
            i + 1
        }
    }
}
