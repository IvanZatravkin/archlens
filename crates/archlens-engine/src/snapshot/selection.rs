use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use archlens_types::Config;
use regex::Regex;

pub const DEFAULT_TESTS: &[&str] = &[
    "**/*.test.*",
    "**/*.spec.*",
    "**/*.e2e.*",
    "**/*.pw.*",
    "**/__tests__/**",
    "tests/**",
    "test/**",
];

pub const DEFAULT_GENERATED: &[&str] =
    &["**/*.generated.*", "**/generated/**", "**/__generated__/**"];

pub const DEFAULT_EXCLUDE: &[&str] = &[
    "**/node_modules/**",
    "**/.git/**",
    "**/dist/**",
    "**/build/**",
    "**/coverage/**",
];

pub const EXCLUDED_DIRECTORIES: [&str; 2] = ["dist", "target"];

// @topic glob-matching
/// A path is excluded when it is, or lies under, an excluded directory.
pub fn is_excluded_directory<S: AsRef<str>>(path: &str, excluded: &[S]) -> bool {
    excluded.iter().any(|directory| {
        path.strip_prefix(directory.as_ref())
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    })
}

/// One `char` per UTF-16 unit, as `?` counts: a surrogate becomes a stand-in no text can hold.
fn utf16_chars(text: &str) -> Cow<'_, str> {
    if text.chars().all(|c| c.len_utf16() == 1) {
        return Cow::Borrowed(text);
    }
    let unit =
        |u: u16| char::from_u32(u.into()).or_else(|| char::from_u32(0x10_0000 + u32::from(u)));
    Cow::Owned(text.encode_utf16().filter_map(unit).collect())
}

// @topic glob-matching
/// Small path-glob dialect matching `src/core/util.ts:glob` (`*`, `**`, `?`).
pub fn glob_match(pattern: &str, path: &str) -> bool {
    let (pattern, path) = (utf16_chars(pattern), utf16_chars(path));
    let (pattern, path) = (pattern.as_ref(), path.as_ref());
    let p_bytes = pattern.as_bytes();
    let mut re = String::with_capacity(pattern.len() * 2 + 4);
    re.push('^');
    let mut i = 0;
    while i < p_bytes.len() {
        let ch = pattern[i..].chars().next().unwrap();
        let clen = ch.len_utf8();
        if ch == '*' && pattern[i + 1..].starts_with('*') {
            i += 2;
            if pattern[i..].starts_with('/') {
                i += 1;
                re.push_str(r"(?:[^\n\r\x{2028}\x{2029}]*/)?");
            } else {
                re.push_str(r"[^\n\r\x{2028}\x{2029}]*");
            }
            continue;
        } else if ch == '*' {
            re.push_str("[^/]*");
        } else if ch == '?' {
            re.push_str("[^/]");
        } else {
            if matches!(
                ch,
                '.' | '*' | '+' | '?' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '[' | ']' | '\\'
            ) {
                re.push('\\');
            }
            re.push(ch);
        }
        i += clen;
    }
    re.push('$');
    static CACHE: OnceLock<Mutex<HashMap<String, Option<Regex>>>> = OnceLock::new();
    let map = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap();
    let compiled = guard
        .entry(pattern.to_string())
        .or_insert_with(|| Regex::new(&re).ok());
    compiled.as_ref().is_some_and(|r| r.is_match(path))
}

// @topic glob-matching
pub fn matches_any(path: &str, patterns: &[String]) -> bool {
    patterns.iter().any(|p| glob_match(p, path))
}

// @topic glob-matching
pub fn matches_any_str(path: &str, patterns: &[&str]) -> bool {
    patterns.iter().any(|p| glob_match(p, path))
}

// @topic source-classification
pub fn is_config_file(path: &str) -> bool {
    if path == "pnpm-workspace.yaml" || path == "Cargo.toml" || path.ends_with("/Cargo.toml") {
        return true;
    }
    let base = path.rsplit('/').next().unwrap_or(path);
    base == "package.json"
        || base == "jsconfig.json"
        || (base.starts_with("tsconfig") && base.ends_with(".json"))
}

// @topic glob-matching
pub fn path_excluded(file: &str, config: &Config) -> bool {
    if matches_any_str(file, DEFAULT_EXCLUDE) {
        return true;
    }
    config
        .exclude
        .as_deref()
        .is_some_and(|exc| matches_any(file, exc))
}

// @topic glob-matching
pub fn path_selected(file: &str, config: &Config) -> bool {
    if path_excluded(file, config) {
        return false;
    }
    let Some(inc) = config.include.as_deref().filter(|v| !v.is_empty()) else {
        return true;
    };
    if is_config_file(file) {
        return true;
    }
    matches_any(file, inc)
}
