use std::collections::HashMap;

use archlens_lang_wgsl::graph::wgsl::NagaModule;
use archlens_types::graph::WgslSpan;

use super::Preamble;
use super::rust_strings::{char_len, is_ident_byte, skip_ws_and_comments};

/// Rewrites Naga's `wgsl:line:column` marks of the composed text to the authored shader, or to the
/// preamble piece that holds the line.
pub(super) fn remap_naga_error(error: &str, preamble: &Preamble) -> String {
    let mut out = String::new();
    let mut last = 0;
    let mut i = 0;
    let bytes = error.as_bytes();
    let number = |from: usize| {
        let digits = bytes[from..]
            .iter()
            .take_while(|byte| byte.is_ascii_digit())
            .count();
        error[from..from + digits]
            .parse::<u64>()
            .ok()
            .map(|value| (value, from + digits))
    };
    while let Some(found) = error[i..].find("wgsl:") {
        let start = i + found;
        i = start + 5;
        if start > 0 && is_ident_byte(bytes.get(start - 1)) {
            continue;
        }
        let Some((line, colon)) = number(start + 5) else {
            continue;
        };
        if bytes.get(colon) != Some(&b':') {
            continue;
        }
        let Some((column, end)) = number(colon + 1) else {
            continue;
        };
        if is_ident_byte(bytes.get(end)) {
            continue;
        }
        out.push_str(&error[last..start]);
        if line > preamble.lines {
            out.push_str(&format!("wgsl:{}:{column}", line - preamble.lines));
        } else if let Some(segment) = preamble
            .segments
            .iter()
            .find(|segment| line >= segment.start_line && line <= segment.end_line)
        {
            let local = line - segment.start_line + 1;
            out.push_str(&format!("(preamble {}:{local}:{column})", segment.desc));
        } else {
            out.push_str(&format!("(preamble:{line}:{column})"));
        }
        last = end;
        i = end;
    }
    out.push_str(&error[last..]);
    out
}

/// Byte spans `fn … }` of the functions declared in the authored text, first definition wins.
fn local_function_spans(source: &str) -> HashMap<&str, WgslSpan> {
    let bytes = source.as_bytes();
    let ident_end = |mut i: usize| {
        while is_ident_byte(bytes.get(i)) {
            i += 1;
        }
        i
    };
    let mut out = HashMap::new();
    let mut i = 0;
    while i < bytes.len() {
        let skipped = skip_ws_and_comments(source, i);
        if skipped > i {
            i = skipped;
            continue;
        }
        if !(bytes[i].is_ascii_alphabetic() || bytes[i] == b'_') {
            i += char_len(source, i);
            continue;
        }
        let word = i;
        i = ident_end(i);
        if &source[word..i] != "fn" {
            continue;
        }
        let name_start = skip_ws_and_comments(source, i);
        let name_end = ident_end(name_start);
        let name = &source[name_start..name_end];
        if name.is_empty() {
            continue;
        }
        let mut j = name_end;
        let mut parens = 0;
        let mut brace = None;
        while j < bytes.len() {
            let skipped = skip_ws_and_comments(source, j);
            if skipped > j {
                j = skipped;
                continue;
            }
            match bytes[j] {
                b'(' => parens += 1,
                b')' if parens > 0 => parens -= 1,
                b'{' if parens == 0 => {
                    brace = Some(j);
                    break;
                }
                b';' if parens == 0 => break,
                _ => {}
            }
            j += char_len(source, j);
        }
        let Some(brace) = brace else {
            continue;
        };
        let mut depth = 1;
        let mut k = brace + 1;
        while k < bytes.len() && depth > 0 {
            let skipped = skip_ws_and_comments(source, k);
            if skipped > k {
                k = skipped;
                continue;
            }
            match bytes[k] {
                b'{' => depth += 1,
                b'}' => depth -= 1,
                _ => {}
            }
            k += char_len(source, k);
        }
        if depth == 0 && !out.contains_key(name) {
            out.insert(
                name,
                WgslSpan {
                    start: word as u32,
                    end: k as u32,
                },
            );
            i = k;
        }
    }
    out
}

pub(super) fn remap_module(module: &mut NagaModule, source: &str, preamble_bytes: u32) {
    let source_bytes = source.len() as u32;
    let remap = |span: WgslSpan| {
        if span.end <= preamble_bytes {
            WgslSpan::default()
        } else {
            WgslSpan {
                start: span.start.saturating_sub(preamble_bytes),
                end: source_bytes.min(span.end - preamble_bytes),
            }
        }
    };
    let local = local_function_spans(source);
    module.functions.retain(|function| {
        function.span.end > preamble_bytes || local.contains_key(function.name.as_str())
    });
    for function in &mut module.functions {
        function.span = match local.get(function.name.as_str()) {
            Some(&span) if function.span.end <= preamble_bytes => span,
            _ => remap(function.span),
        };
        for call in &mut function.calls {
            call.span = remap(call.span);
        }
    }
    for binding in &mut module.bindings {
        binding.span = remap(binding.span);
    }
    for item in &mut module.structs {
        item.span = remap(item.span);
    }
    for entry in &mut module.entry_points {
        entry.span = if entry.span.end > preamble_bytes {
            remap(entry.span)
        } else {
            local.get(entry.name.as_str()).copied().unwrap_or_default()
        };
    }
}
