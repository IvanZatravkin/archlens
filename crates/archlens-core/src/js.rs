//! JavaScript and Node behaviour that ported code must reproduce.

use std::cmp::Ordering;

mod log;
mod numbers;
mod objects;
mod parse;
mod paths;
mod serde_numbers;
mod stringify;
mod strings;

pub use archlens_types::collapse_space;
pub use log::{math_log, math_log1p};
pub use numbers::{
    math_hypot, math_round, number_to_string, to_exponential, to_fixed, to_js_string, to_number,
};
pub use objects::object_entries;
pub use parse::{as_javascript, json_parse};
pub use paths::{
    node_fs_error, node_fs_error_or_display, path_basename, path_dirname, path_join,
    path_normalize, path_resolve,
};
pub(crate) use serde_numbers::json_number;
pub use serde_numbers::{JsNumbers, deserialize_present, serialize_numbers};
pub use stringify::{json_stringify, json_stringify_pretty, to_js_json_string, to_js_json_writer};
pub use strings::{
    is_js_space, js_cmp, js_trim, js_trim_end, js_trim_start, locale_compare, to_lower_case,
    utf16_len, utf16_slice,
};

/// Compares lowercase JavaScript strings, then uses their original UTF-16 order as a tie-breaker.
pub fn cmp_ci(a: &str, b: &str) -> Ordering {
    js_cmp(&to_lower_case(a), &to_lower_case(b)).then_with(|| js_cmp(a, b))
}

// @topic uri-percent-encoding
/// Matches the JavaScript encodeURIComponent safe set and uppercase percent escapes.
pub fn encode_uri_component(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// The index keys JavaScript places before other object keys.
pub fn array_index(key: &str) -> Option<u32> {
    objects::array_index(key)
}

#[cfg(test)]
mod tests;
