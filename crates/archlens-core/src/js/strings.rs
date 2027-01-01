/// `a.localeCompare(b)`.
pub use archlens_engine::snapshot::js_locale_cmp as locale_compare;

// @topic utf16-text-slicing
/// `s.length`.
pub fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

// @topic utf16-text-slicing
/// `s.slice(start, end)`. A surrogate pair cut in half becomes U+FFFD.
pub fn utf16_slice(s: &str, start: isize, end: Option<isize>) -> String {
    let units: Vec<u16> = s.encode_utf16().collect();
    let len = units.len() as isize;
    let clamp = |i: isize| if i < 0 { (len + i).max(0) } else { i.min(len) };
    let (from, to) = (clamp(start), end.map_or(len, clamp));
    if to <= from {
        return String::new();
    }
    String::from_utf16_lossy(&units[from as usize..to as usize])
}

/// The order of `<` and of `.sort()` without a comparator.
pub use archlens_engine::snapshot::js_cmp;

/// What `\s` matches in a JavaScript regex and what `trim` removes.
pub use archlens_types::is_js_space;

// @topic utf16-text-slicing
/// `s.trim()`.
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

// @topic utf16-text-slicing
/// `s.trimStart()`.
pub fn js_trim_start(s: &str) -> &str {
    s.trim_start_matches(is_js_space)
}

// @topic utf16-text-slicing
/// `s.trimEnd()`.
pub fn js_trim_end(s: &str) -> &str {
    s.trim_end_matches(is_js_space)
}

/// `s.toLowerCase()`, including the final sigma and dotted capital I rules.
pub fn to_lower_case(s: &str) -> String {
    s.to_lowercase()
}
