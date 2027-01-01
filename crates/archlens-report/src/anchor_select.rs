//! Port of `src/report/anchor-select.ts`: the lines an anchor's `within` header and `match`
//! substring denote. Text is scanned by UTF-16 unit, so offsets mean what they mean in JavaScript.

use archlens_core::js;
use archlens_report_model::text_scan::{find, units};

mod bodies;
mod expressions;

use bodies::Span;
pub use bodies::{ScanLanguage, mask_non_code};

// @topic source-classification
pub fn scan_language_of(file: &str) -> Option<ScanLanguage> {
    let ext = js::to_lower_case(&file[file.rfind('.')?..]);
    match ext.as_str() {
        ".rs" => Some(ScanLanguage::Rust),
        ".wgsl" => Some(ScanLanguage::Wgsl),
        ".ts" | ".tsx" | ".mts" | ".cts" | ".js" | ".jsx" | ".mjs" | ".cjs" => {
            Some(ScanLanguage::Ecmascript)
        }
        _ => None,
    }
}

fn line_of(text: &[u16], index: usize) -> u32 {
    let end = index.min(text.len());
    1 + text[..end]
        .iter()
        .filter(|&&u| u == u16::from(b'\n'))
        .count() as u32
}

fn lines_of(text: &[u16], indexes: impl Iterator<Item = usize>) -> String {
    indexes
        .map(|i| line_of(text, i).to_string())
        .collect::<Vec<_>>()
        .join(", ")
}

/// Brace blocks, or concise arrow expressions, whose header (`within`) occurs in code. The error is
/// the reason.
fn header_blocks(
    text: &[u16],
    code: &[u16],
    header: &str,
    lang: ScanLanguage,
) -> Result<Vec<Span>, String> {
    let mut blocks = Vec::new();
    let mut from = 0;
    while let Some(found) = find(text, from, header) {
        if found >= text.len() {
            break;
        }
        from = found + 1;
        if code[found] != text[found] {
            continue;
        }
        if let Some(open) = bodies::body_open(code, found) {
            let Some(close) = bodies::closing_brace(code, open) else {
                return Err(format!(
                    "the block opened at line {} never closes",
                    line_of(text, open)
                ));
            };
            blocks.push(Span {
                from: found,
                to: close + 1,
            });
        } else if let Some(concise) = expressions::concise_arrow_block(code, found, lang, text) {
            blocks.push(concise);
        }
    }
    Ok(blocks)
}

// @topic anchor-resolution
#[derive(Clone, Copy, Debug, Default)]
pub struct SelectSpec<'a> {
    pub within: Option<&'a str>,
    pub matching: Option<&'a str>,
    /// `match.length` when the authored `match` is not a string: `matching` is then the text it is
    /// searched as, and a value without a length (`NaN`) matches nowhere.
    pub matching_length: Option<f64>,
}

// @topic anchor-resolution
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SelectedLines {
    pub start_line: u32,
    pub end_line: u32,
}

// @topic anchor-resolution
/// The error is the reason.
pub fn select_lines(file: &str, text: &str, spec: SelectSpec<'_>) -> Result<SelectedLines, String> {
    let text = units(text);
    let mut window = Span {
        from: 0,
        to: text.len(),
    };
    let mut scope = "the whole file".to_string();
    if let Some(within) = spec.within {
        if within.is_empty() {
            return Err("within is empty".into());
        }
        let Some(lang) = scan_language_of(file) else {
            return Err(format!(
                "within needs a Rust, WGSL or TS/JS file; {file} is not one"
            ));
        };
        let blocks = header_blocks(&text, &bodies::mask(&text, lang), within, lang)
            .map_err(|reason| format!("within \"{within}\": {reason}"))?;
        let [block] = blocks[..] else {
            let found = if blocks.is_empty() {
                "matches no brace-delimited block".to_string()
            } else {
                format!(
                    "matches {} blocks, at lines {}",
                    blocks.len(),
                    lines_of(&text, blocks.iter().map(|b| b.from))
                )
            };
            return Err(format!("within \"{within}\" {found}"));
        };
        window = block;
        scope = format!(
            "the block at lines {}-{}",
            line_of(&text, window.from),
            line_of(&text, window.to.saturating_sub(1))
        );
    }
    let span = if let Some(needle) = spec.matching {
        if needle.is_empty() && spec.matching_length.is_none() {
            return Err("match is empty".into());
        }
        let length = spec
            .matching_length
            .unwrap_or_else(|| js::utf16_len(needle) as f64);
        let mut hits = Vec::new();
        let mut from = window.from;
        while let Some(found) = find(&text, from, needle) {
            // False for a `NaN` length, as the comparison is in JavaScript.
            let fits = found as f64 + length <= window.to as f64;
            if !fits || found >= text.len() {
                break;
            }
            hits.push(found);
            from = found + 1;
        }
        let [hit] = hits[..] else {
            let found = if hits.is_empty() {
                "matches nothing".to_string()
            } else {
                format!(
                    "matches {} places, at lines {}",
                    hits.len(),
                    lines_of(&text, hits.iter().copied())
                )
            };
            return Err(format!("match \"{needle}\" {found} in {scope}"));
        };
        Span {
            from: hit,
            to: hit + (length as usize),
        }
    } else {
        window
    };
    Ok(SelectedLines {
        start_line: line_of(&text, span.from),
        end_line: line_of(&text, span.to.saturating_sub(1)),
    })
}

#[cfg(test)]
mod tests;
