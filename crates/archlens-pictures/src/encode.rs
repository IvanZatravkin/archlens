//! Mirrors `src/pictures/encode.ts`: the text and card forms of every view.

use crate::model::{GateMode, GateOutcome};
use archlens_core::js::{js_trim, number_to_string, to_fixed, utf16_slice};
use std::cmp::Ordering;

/// The 25 KB picture-or-text gate sits between the measured 15.5 KB losers (sparse views W1=7.9 KB,
/// W2=15.5 KB where pictures cost more tokens than text) and the 31.2 KB winners (V1=31.2 KB,
/// V2=37.1 KB, RV1=42.5 KB, RV2=71.4 KB where pictures plus cards saved 25%-51% net tokens).
pub const PICTURE_GATE_BYTES: usize = 25_000;
pub const RUNTIME_TOP_ROUTES: usize = 14;
pub const RUNTIME_TOP_FOLDERS: usize = 14;

/// TypeScript's defaults are `GateMode::Auto` and `has_picture = true`.
pub fn decide_picture_mode(compact_text: &str, mode: GateMode, has_picture: bool) -> GateOutcome {
    if !has_picture {
        return GateOutcome::Text;
    }
    match mode {
        GateMode::Picture => GateOutcome::Picture,
        GateMode::Text => GateOutcome::Text,
        GateMode::Auto if compact_text.len() >= PICTURE_GATE_BYTES => GateOutcome::Picture,
        GateMode::Auto => GateOutcome::Text,
    }
}

pub(crate) fn clean_tab(s: &str) -> String {
    js_trim(&s.replace(['\t', '\r', '\n'], " ")).to_string()
}

pub(crate) fn revision(rev: Option<&str>, fallback: &str, length: isize) -> String {
    utf16_slice(rev.unwrap_or(fallback), 0, Some(length))
}

pub(crate) fn flag(value: bool) -> u8 {
    u8::from(value)
}

pub(crate) fn out_first(dir: &str) -> u8 {
    u8::from(dir != "out")
}

pub(crate) fn fmt_compact_delta(added: u64, removed: u64, modified: u64) -> String {
    let parts: Vec<String> = [('+', added), ('-', removed), ('~', modified)]
        .into_iter()
        .filter(|&(_, n)| n != 0)
        .map(|(sym, n)| format!("{sym}{n}"))
        .collect();
    if parts.is_empty() {
        "0".to_string()
    } else {
        parts.join("/")
    }
}

pub(crate) fn sorted_by<T>(items: &[T], compare: impl Fn(&T, &T) -> Ordering) -> Vec<&T> {
    let mut out: Vec<&T> = items.iter().collect();
    out.sort_by(|a, b| compare(a, b));
    out
}

pub(crate) fn fmt_share_pct(share: f64) -> String {
    format!("{}%", to_fixed(share * 100.0, 1))
}

pub(crate) fn fmt_opt_num(v: Option<f64>) -> String {
    v.map_or_else(|| "-".to_string(), number_to_string)
}
