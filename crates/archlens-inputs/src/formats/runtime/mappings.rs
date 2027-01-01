use serde_json::Value;

use archlens_core::connectors::runtime::{DecodedSourceMapSegment, ParsedSourceMap};
use archlens_core::js::{json_parse, to_js_string};
use archlens_runtime::runtime::line_index::{index_for_offset, line_starts};

fn base64_digit(unit: u16) -> Option<i32> {
    let digit = match u8::try_from(unit).ok()? {
        c @ b'A'..=b'Z' => c - b'A',
        c @ b'a'..=b'z' => c - b'a' + 26,
        c @ b'0'..=b'9' => c - b'0' + 52,
        b'+' => 62,
        b'/' => 63,
        _ => return None,
    };
    Some(i32::from(digit))
}

fn decode_vlq_mappings(mappings: &str) -> Result<Vec<Vec<DecodedSourceMapSegment>>, String> {
    let comma = u16::from(b',');
    let mut source_index = 0i64;
    let mut original_line = 0i64;
    let mut original_column = 0i64;
    let mut name_index = 0i64;
    let mut lines = Vec::new();

    for line in mappings.split(';') {
        let units: Vec<u16> = line.encode_utf16().collect();
        let mut segments = Vec::new();
        let mut generated_column = 0i64;
        let mut i = 0;
        while i < units.len() {
            if units[i] == comma {
                i += 1;
                continue;
            }
            let mut values = Vec::new();
            while i < units.len() && units[i] != comma {
                let mut shift = 0u32;
                let mut acc = 0i64;
                loop {
                    let Some(&unit) = units.get(i) else {
                        return Err("Truncated VLQ segment in source map".to_string());
                    };
                    i += 1;
                    let digit =
                        base64_digit(unit).ok_or("Invalid base64 character in source map VLQ")?;
                    // JavaScript shifts 32-bit integers, taking the count modulo 32.
                    acc += i64::from((digit & 31).wrapping_shl(shift));
                    shift = shift.wrapping_add(5);
                    if digit & 32 == 0 {
                        break;
                    }
                }
                let word = acc as i32;
                let half = i64::from(word >> 1);
                values.push(if word & 1 == 1 { -half } else { half });
            }
            let Some(&column_delta) = values.first() else {
                continue;
            };
            generated_column += column_delta;
            if values.len() >= 4 {
                source_index += values[1];
                original_line += values[2];
                original_column += values[3];
                let name = values.get(4).map(|delta| {
                    name_index += delta;
                    name_index
                });
                segments.push(DecodedSourceMapSegment {
                    generated_column,
                    source_index,
                    original_line,
                    original_column,
                    name_index: name,
                });
            } else {
                // Unmapped, so that later columns do not inherit the previous mapping.
                segments.push(DecodedSourceMapSegment {
                    generated_column,
                    source_index: -1,
                    original_line: -1,
                    original_column: -1,
                    name_index: None,
                });
            }
            if units.get(i) == Some(&comma) {
                i += 1;
            }
        }
        lines.push(segments);
    }
    Ok(lines)
}

/// `JSON.parse(raw.toString('utf8'))`.
pub(super) fn parse_json_bytes(raw: &[u8]) -> Result<Value, String> {
    json_parse(&String::from_utf8_lossy(raw))
}

// @topic source-map-runtime
pub fn parse_source_map_text(raw: &[u8]) -> Result<ParsedSourceMap, String> {
    let json = parse_json_bytes(raw)?;
    let Some(object) = json.as_object() else {
        return Err("Source map must be a JSON object".to_string());
    };
    let version = object.get("version");
    if version.and_then(Value::as_f64) != Some(3.0) {
        let shown = version.map_or_else(|| "undefined".to_string(), to_js_string);
        return Err(format!("Unsupported source map version: {shown}"));
    }
    let sources: Option<Vec<String>> =
        object
            .get("sources")
            .and_then(Value::as_array)
            .and_then(|items| {
                items
                    .iter()
                    .map(|s| s.as_str().map(str::to_string))
                    .collect()
            });
    let sources = sources.ok_or("Source map sources must be an array of strings")?;
    let mappings = object
        .get("mappings")
        .and_then(Value::as_str)
        .ok_or("Source map mappings must be a string")?;
    let sources_content = match object.get("sourcesContent") {
        None => None,
        Some(Value::Array(items)) => Some(items.clone()),
        Some(_) => {
            return Err("Source map sourcesContent must be an array when present".to_string());
        }
    };
    let text = |key: &str| object.get(key).and_then(Value::as_str).map(str::to_string);
    Ok(ParsedSourceMap {
        version: 3,
        file: text("file"),
        source_root: text("sourceRoot"),
        sources,
        sources_content,
        lines: decode_vlq_mappings(mappings)?,
    })
}

// @topic line-offset-indexing
/// Line starts in UTF-16 code units.
pub fn compute_line_starts(text: &str) -> Vec<i64> {
    line_starts(text)
        .into_iter()
        .map(|start| start as i64)
        .collect()
}

// @topic line-offset-indexing
pub fn offset_to_line_col(line_starts: &[i64], offset: i64) -> (usize, i64) {
    let line = index_for_offset(line_starts, offset);
    (line, offset - line_starts[line])
}
