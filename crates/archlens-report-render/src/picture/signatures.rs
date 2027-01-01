use std::sync::LazyLock;

use archlens_core::js::{is_js_space, js_trim, js_trim_end, utf16_len, utf16_slice};
use regex::Regex;

use super::geometry::{TextClass, picture_font};
use super::wrap::advance;

mod lex;

pub(super) use archlens_core::js::collapse_space;
pub(super) use lex::find_matching_paren;
use lex::{collect, skip_angle_group, skip_quoted_or_lifetime, split_top_level, trimmed, unquoted};

// ---- Compact type signatures ----

/// JavaScript's `\s`, as a regex class body.
pub(super) const SPACE: &str =
    r"\t-\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";

/// Compiles `pattern` with every `\s` and `\S` given JavaScript's meaning.
pub(super) fn js_regex(pattern: &str) -> Regex {
    let pattern = pattern
        .replace(r"\s", &format!("[{SPACE}]"))
        .replace(r"\S", &format!("[^{SPACE}]"));
    Regex::new(&pattern).expect("a valid pattern")
}

pub(super) fn strip_wgsl_attributes(text: &str) -> String {
    static ATTRIBUTE: LazyLock<Regex> =
        LazyLock::new(|| js_regex(r"@[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?\s*"));
    js_trim(&ATTRIBUTE.replace_all(text, "")).to_string()
}

pub(super) fn strip_rust_noise(text: &str) -> String {
    static RULES: LazyLock<[(Regex, &str); 6]> = LazyLock::new(|| {
        [
            (js_regex(r"&'[A-Za-z_][A-Za-z0-9_]*\s+"), "&"),
            (js_regex(r"<\s*'[A-Za-z_][A-Za-z0-9_]*\s*,\s*"), "<"),
            (js_regex(r",\s*'[A-Za-z_][A-Za-z0-9_]*\s*>"), ">"),
            (js_regex(r"<\s*'[A-Za-z_][A-Za-z0-9_]*\s*>"), ""),
            (js_regex(r"'[A-Za-z_][A-Za-z0-9_]*\s+"), ""),
            (
                js_regex(r"(?-u:\b)(?:[a-z_][a-z0-9_]*::)+([A-Za-z_][A-Za-z0-9_]*)"),
                "${1}",
            ),
        ]
    });
    RULES.iter().fold(text.to_string(), |text, (rule, with)| {
        rule.replace_all(&text, *with).into_owned()
    })
}

pub(super) fn collapse_long_braces(text: &str) -> String {
    let s: Vec<char> = text.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < s.len() {
        if s[i] == '{' {
            let mut depth = 0i32;
            let end = unquoted(&s, i).find_map(|(j, ch)| {
                match ch {
                    '{' => depth += 1,
                    '}' => {
                        depth -= 1;
                        if depth == 0 {
                            return Some(j);
                        }
                    }
                    _ => {}
                }
                None
            });
            if let Some(end) = end
                && s[i..=end].iter().map(|c| c.len_utf16()).sum::<usize>() > 12
            {
                out.push_str("{…}");
                i = end + 1;
                continue;
            }
        }
        out.push(s[i]);
        i += 1;
    }
    out
}

pub(super) fn clean_compact_type(raw: &str) -> String {
    collapse_long_braces(&strip_rust_noise(&strip_wgsl_attributes(&collapse_space(
        raw,
    ))))
}

/// The signature from its parameter list on, if `sig` reads as a callable.
pub(super) fn strip_callable_prefix(sig: &str) -> Option<String> {
    let text: Vec<char> = js_trim(sig).chars().collect();
    if text.is_empty() {
        return None;
    }
    if text[0] == '(' {
        return Some(collect(&text));
    }
    let mut i = 0;
    let (mut saw_stage, mut saw_fn, mut saw_async) = (false, false, false);
    let skip = |i: &mut usize, keep: &dyn Fn(char) -> bool| {
        while *i < text.len() && keep(text[*i]) {
            *i += 1;
        }
    };
    let ident = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '$';
    let ident_start = |c: char| c.is_ascii_alphabetic() || c == '_' || c == '$';
    while i < text.len() {
        skip(&mut i, &is_js_space);
        let &ch = text.get(i)?;
        if ch == '@' {
            i += 1;
            let start = i;
            skip(&mut i, &|c| {
                c.is_ascii_alphanumeric() || c == '_' || c == ':'
            });
            let name = collect(&text[start..i]).to_ascii_lowercase();
            saw_stage |= matches!(name.as_str(), "vertex" | "fragment" | "compute");
            skip(&mut i, &is_js_space);
            if text.get(i) == Some(&'(') {
                i = find_matching_paren(&text, i)? + 1;
            }
            continue;
        }
        if ch == '<' {
            if !saw_stage && !saw_fn && !saw_async {
                return None;
            }
            i = skip_angle_group(&text, i)?;
            continue;
        }
        if ch == '(' {
            if saw_fn || saw_stage {
                return Some(collect(&text[i..]));
            }
            if saw_async {
                let close = find_matching_paren(&text, i)?;
                let rest = trimmed(&text[close + 1..]);
                if rest.starts_with("=>") || rest.starts_with("->") || rest.starts_with(':') {
                    return Some(collect(&text[i..]));
                }
            }
            return None;
        }
        if !ident_start(ch) {
            return None;
        }
        let start = i;
        skip(&mut i, &ident);
        match collect(&text[start..i]).as_str() {
            "pub" => {
                skip(&mut i, &is_js_space);
                if text.get(i) == Some(&'(') {
                    i = find_matching_paren(&text, i)? + 1;
                }
            }
            "extern" => {
                skip(&mut i, &is_js_space);
                if text.get(i) == Some(&'"') {
                    i = skip_quoted_or_lifetime(&text, i);
                }
            }
            "async" => saw_async = true,
            "export" | "default" | "declare" | "unsafe" | "const" => {}
            "fn" | "function" => {
                saw_fn = true;
                skip(&mut i, &is_js_space);
                if text.get(i).is_some_and(|&c| ident_start(c)) {
                    skip(&mut i, &ident);
                }
            }
            _ => return None,
        }
    }
    None
}

pub(super) fn compact_param_type(param: &str) -> String {
    static SELF: LazyLock<Regex> = LazyLock::new(|| {
        js_regex(r"^(?:&(?:'[A-Za-z_][A-Za-z0-9_]*\s+)?(?:mut\s+)?|mut\s+)?self(?:\s*:(?s:.)+)?$")
    });
    static THIS: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^this(?:\s*:(?s:.)+)?$"));
    let bare = strip_wgsl_attributes(js_trim(param));
    if SELF.is_match(&bare) || THIS.is_match(&bare) {
        return String::new();
    }
    let parts = split_top_level(&bare, ':');
    if parts.len() >= 2 {
        let optional = js_trim(&parts[0]).ends_with('?');
        let clean = clean_compact_type(js_trim(&parts[1..].join(":")));
        return if optional && !clean.ends_with('?') {
            format!("{clean}?")
        } else {
            clean
        };
    }
    clean_compact_type(&bare)
}

pub(super) fn compact_param_for_tight_budget(param: &str) -> String {
    static CALLBACK: LazyLock<Regex> = LazyLock::new(|| {
        js_regex(r"(?-u:\b)(?:impl\s+)?Fn(?:Mut|Once)?\s*\([^)]*\)\s*(?:->\s*\S+(?:<[^>]*>)?)?")
    });
    static GENERIC: LazyLock<Regex> = LazyLock::new(|| js_regex(r"<([^>]*)>"));
    let short = CALLBACK.replace_all(param, "Fn(…)");
    GENERIC
        .replace_all(&short, |m: &regex::Captures<'_>| {
            if utf16_len(&m[1]) >= 13 {
                "<…>".to_string()
            } else {
                m[0].to_string()
            }
        })
        .into_owned()
}

/// Drops a trailing wire arrow that a cut left behind.
pub(super) fn drop_dangling_arrow(text: &str) -> &str {
    text.strip_suffix('→')
        .or_else(|| text.strip_suffix("->"))
        .map_or(text, js_trim_end)
}

/// `cut` with an ellipsis; an empty cut keeps the first character of `whole`.
pub(super) fn ellipsize(cut: &str, whole: &str) -> String {
    let cut = drop_dangling_arrow(js_trim_end(cut));
    if cut.is_empty() {
        format!("{}…", utf16_slice(whole, 0, Some(1)))
    } else {
        format!("{cut}…")
    }
}

pub(super) fn cap_chars(text: &str, max_chars: usize) -> String {
    if utf16_len(text) <= max_chars {
        return text.to_string();
    }
    let keep = max_chars.saturating_sub(1).max(1);
    ellipsize(&utf16_slice(text, 0, Some(keep as isize)), text)
}

/// The text after a leading `=>`, `->` or `:` of a return type, when it stays on one line.
pub(super) fn return_type(rest: &str) -> Option<&str> {
    let tail = rest
        .strip_prefix("=>")
        .or_else(|| rest.strip_prefix("->"))
        .or_else(|| rest.strip_prefix(':'))?
        .trim_start_matches(is_js_space);
    (!tail.contains(['\n', '\r', '\u{2028}', '\u{2029}'])).then_some(tail)
}

pub(super) fn compact_signature(sig: &str, max_chars: usize) -> String {
    let Some(callable) = strip_callable_prefix(sig).filter(|c| !c.is_empty()) else {
        return clean_compact_type(sig);
    };
    let s: Vec<char> = callable.chars().collect();
    let Some(close) = find_matching_paren(&s, 0) else {
        return clean_compact_type(&callable);
    };
    let raw_params = trimmed(&s[1.min(close)..close]);
    let raw_rest = trimmed(&s[close + 1..]);
    let suffix = match return_type(&raw_rest) {
        Some(ret) => {
            let ret = clean_compact_type(ret);
            if ret.is_empty() {
                String::new()
            } else {
                format!(" → {ret}")
            }
        }
        None if raw_rest.is_empty() => String::new(),
        None => format!(" {}", clean_compact_type(&raw_rest)),
    };
    let raw_list = if raw_params.is_empty() {
        Vec::new()
    } else {
        split_top_level(&raw_params, ',')
    };
    let mut params: Vec<String> = raw_list
        .iter()
        .map(|p| compact_param_type(p))
        .filter(|p| !p.is_empty())
        .collect();
    if !raw_list.is_empty() && params.is_empty() {
        params = vec!["self".to_string()];
    }
    let fits = |text: &str| utf16_len(text) <= max_chars;
    let full = format!("({}){suffix}", params.join(", "));
    if fits(&full) {
        return full;
    }
    for keep in (1..params.len()).rev() {
        let candidate = format!("({}, …){suffix}", params[..keep].join(", "));
        if fits(&candidate) {
            return candidate;
        }
    }
    if let Some(first) = params.first() {
        let first = compact_param_for_tight_budget(first);
        let more = if params.len() > 1 { ", …" } else { "" };
        let candidate = format!("({first}{more}){suffix}");
        if fits(&candidate) {
            return candidate;
        }
    }
    let min = format!("({}){suffix}", if params.is_empty() { "" } else { "…" });
    cap_chars(&min, max_chars)
}

pub(super) fn truncate_type_to_width(text: &str, max_px: f64) -> String {
    if advance(TextClass::Ref, text) <= max_px {
        return text.to_string();
    }
    let size = f64::from(picture_font(TextClass::Ref).size);
    let mut k = (utf16_len(text) as isize - 1).min((max_px / (0.61 * size)).floor() as isize);
    let cut = |k: isize| utf16_slice(text, 0, Some(k));
    while k > 3 && advance(TextClass::Ref, &format!("{}…", js_trim_end(&cut(k)))) > max_px {
        k -= 1;
    }
    ellipsize(&cut(k.max(1)), text)
}

// ---- Port rows ----
