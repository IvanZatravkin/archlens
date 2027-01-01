use super::fixtures::SignatureArity;
use super::scan::{
    RECEIVER_SELF_RE, RECEIVER_SELF_TYPED_RE, RECEIVER_THIS_RE, char_at, prev_ascii_byte,
    skip_balanced, skip_literal_or_comment,
};

mod header;

fn split_top_level_params(inner: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut start = 0usize;
    let mut parens = 0usize;
    let mut brackets = 0usize;
    let mut braces = 0usize;
    let mut angles = 0usize;
    let mut i = 0usize;
    while i < inner.len() {
        let after_lit = skip_literal_or_comment(inner, i, false, false);
        if after_lit > i {
            i = after_lit;
            continue;
        }
        let Some((ch, len)) = char_at(inner, i) else {
            break;
        };
        match ch {
            '(' => parens += 1,
            ')' => parens = parens.saturating_sub(1),
            '[' => brackets += 1,
            ']' => brackets = brackets.saturating_sub(1),
            '{' => braces += 1,
            '}' => braces = braces.saturating_sub(1),
            '<' => angles += 1,
            '>' if !matches!(prev_ascii_byte(inner, i), Some(b'=' | b'-')) => {
                angles = angles.saturating_sub(1);
            }
            ',' if parens == 0 && brackets == 0 && braces == 0 && angles == 0 => {
                parts.push(inner[start..i].trim().to_string());
                start = i + len;
            }
            _ => {}
        }
        i += len;
    }
    let tail = inner[start..].trim();
    if !tail.is_empty() {
        parts.push(tail.to_string());
    }
    parts
}

fn has_top_level_param_feature(inner: &str) -> bool {
    let mut parens = 0usize;
    let mut brackets = 0usize;
    let mut braces = 0usize;
    let mut angles = 0usize;
    let mut i = 0usize;
    while i < inner.len() {
        let after_lit = skip_literal_or_comment(inner, i, false, false);
        if after_lit > i {
            i = after_lit;
            continue;
        }
        let Some((ch, len)) = char_at(inner, i) else {
            break;
        };
        match ch {
            '(' => parens += 1,
            ')' => parens = parens.saturating_sub(1),
            '[' => brackets += 1,
            ']' => brackets = brackets.saturating_sub(1),
            '{' => braces += 1,
            '}' => braces = braces.saturating_sub(1),
            '<' => angles += 1,
            '>' if !matches!(prev_ascii_byte(inner, i), Some(b'=' | b'-')) => {
                angles = angles.saturating_sub(1);
            }
            _ if parens == 0
                && brackets == 0
                && braces == 0
                && angles == 0
                && (matches!(ch, ',' | ':' | '?') || inner[i..].starts_with("...")) =>
            {
                return true;
            }
            _ => {}
        }
        i += len;
    }
    false
}

fn has_top_level_optional_or_default(param: &str) -> bool {
    let bytes = param.as_bytes();
    let mut parens = 0usize;
    let mut brackets = 0usize;
    let mut braces = 0usize;
    let mut angles = 0usize;
    let mut i = 0usize;
    while i < param.len() {
        let after_lit = skip_literal_or_comment(param, i, false, false);
        if after_lit > i {
            i = after_lit;
            continue;
        }
        let Some((ch, len)) = char_at(param, i) else {
            break;
        };
        match ch {
            '(' => parens += 1,
            ')' => parens = parens.saturating_sub(1),
            '[' => brackets += 1,
            ']' => brackets = brackets.saturating_sub(1),
            '{' => braces += 1,
            '}' => braces = braces.saturating_sub(1),
            '<' => angles += 1,
            '>' if !matches!(prev_ascii_byte(param, i), Some(b'=' | b'-')) => {
                angles = angles.saturating_sub(1);
            }
            '?' if parens == 0 && brackets == 0 && braces == 0 && angles == 0 => return true,
            '=' if parens == 0 && brackets == 0 && braces == 0 && angles == 0 => {
                let next = bytes.get(i + 1).copied();
                let prev = prev_ascii_byte(param, i);
                if !matches!(next, Some(b'>' | b'='))
                    && !matches!(prev, Some(b'=' | b'!' | b'<' | b'>'))
                {
                    return true;
                }
            }
            _ => {}
        }
        i += len;
    }
    false
}

fn is_receiver_param(param: &str, is_rust_or_method: bool) -> bool {
    let trimmed = param.trim();
    if RECEIVER_SELF_RE.is_match(trimmed) || RECEIVER_THIS_RE.is_match(trimmed) {
        return true;
    }
    is_rust_or_method && RECEIVER_SELF_TYPED_RE.is_match(trimmed)
}

fn parse_single_signature_arity(sig: &str) -> Option<SignatureArity> {
    let text = sig.trim();
    if text.is_empty() || text.starts_with('{') || text.starts_with('[') {
        return None;
    }
    let (i, has_fn_keyword, has_callable_header) = header::scan_signature_header(text)?;

    if text.as_bytes().get(i) != Some(&b'(') {
        return None;
    }
    let close_idx = skip_balanced(text, i, b'(', b')', false, false)?;
    let inner = &text[i + 1..close_idx - 1];
    let after = text[close_idx..].trim();
    let has_return = after.starts_with("=>") || after.starts_with("->") || after.starts_with(':');

    if !has_fn_keyword && !has_callable_header && !has_return {
        if !after.is_empty() {
            return None;
        }
        let trimmed_inner = inner.trim();
        if !trimmed_inner.is_empty()
            && !has_top_level_param_feature(trimmed_inner)
            && !is_receiver_param(trimmed_inner, false)
        {
            return None;
        }
    }

    let raw_params = split_top_level_params(inner);
    let is_rust_or_method = has_fn_keyword || after.starts_with("->");
    let params = if !raw_params.is_empty() && is_receiver_param(&raw_params[0], is_rust_or_method) {
        &raw_params[1..]
    } else {
        &raw_params[..]
    };

    let mut last_required_idx: Option<usize> = None;
    let mut has_rest = false;
    for (idx, param) in params.iter().enumerate() {
        if param.starts_with("...") {
            has_rest = true;
        } else if !has_top_level_optional_or_default(param) {
            last_required_idx = Some(idx);
        }
    }
    Some(SignatureArity {
        min: last_required_idx.map_or(0, |idx| idx + 1),
        max: if has_rest { None } else { Some(params.len()) },
    })
}
fn split_top_level_lines(sig: &str) -> Vec<String> {
    let mut lines = Vec::new();
    let mut start = 0usize;
    let mut parens = 0usize;
    let mut brackets = 0usize;
    let mut braces = 0usize;
    let mut angles = 0usize;
    let mut i = 0usize;
    while i < sig.len() {
        let after_lit = skip_literal_or_comment(sig, i, false, false);
        if after_lit > i {
            i = after_lit;
            continue;
        }
        let Some((ch, len)) = char_at(sig, i) else {
            break;
        };
        match ch {
            '(' => parens += 1,
            ')' => parens = parens.saturating_sub(1),
            '[' => brackets += 1,
            ']' => brackets = brackets.saturating_sub(1),
            '{' => braces += 1,
            '}' => braces = braces.saturating_sub(1),
            '<' => angles += 1,
            '>' if !matches!(prev_ascii_byte(sig, i), Some(b'=' | b'-')) => {
                angles = angles.saturating_sub(1);
            }
            '\n' if parens == 0 && brackets == 0 && braces == 0 && angles == 0 => {
                let part = sig[start..i].trim();
                if !part.is_empty() {
                    lines.push(part.to_string());
                }
                start = i + len;
            }
            _ => {}
        }
        i += len;
    }
    let tail = sig[start..].trim();
    if !tail.is_empty() {
        lines.push(tail.to_string());
    }
    lines
}

/// Extracts `[min, max]` argument arity from a TS, WGSL, or Rust callable signature.
/// Mirrors `src/report/contract-proof.ts:parseSignatureArity`.
pub fn parse_signature_arity(text: &str) -> Option<SignatureArity> {
    let parts = split_top_level_lines(text);
    if parts.len() > 1 {
        let mut arities = Vec::with_capacity(parts.len());
        let mut all_some = true;
        for part in &parts {
            if let Some(a) = parse_single_signature_arity(part) {
                arities.push(a);
            } else {
                all_some = false;
                break;
            }
        }
        if all_some && !arities.is_empty() {
            let min = arities.iter().map(|a| a.min).min().unwrap();
            let max = if arities.iter().any(|a| a.max.is_none()) {
                None
            } else {
                arities.iter().filter_map(|a| a.max).max()
            };
            return Some(SignatureArity { min, max });
        }
    }
    parse_single_signature_arity(text)
}
