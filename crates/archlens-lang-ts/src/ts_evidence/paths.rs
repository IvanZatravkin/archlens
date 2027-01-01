use std::collections::HashSet;

use archlens_types::{EngineSnapshot, Span};
use serde_json::Value;

use archlens_types::ts_types::EngineLocation;

pub(super) fn is_js_file(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [".js", ".jsx", ".cjs", ".mjs"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

pub(crate) fn package_name_of(spec: &str) -> String {
    let stripped = spec.strip_prefix("node:").unwrap_or(spec);
    let mut parts = stripped.split(['/', '?', '#']);
    let first = parts.next().unwrap_or(stripped);
    if first.starts_with('@')
        && let Some(second) = parts.next()
    {
        return format!("{first}/{second}");
    }
    first.to_string()
}

pub(crate) fn declared_package_names(snapshot: &EngineSnapshot) -> HashSet<String> {
    let mut out = HashSet::new();
    let Some(text) = snapshot.files.get("package.json") else {
        return out;
    };
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(text) else {
        return out;
    };
    for section in [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies",
    ] {
        if let Some(Value::Object(deps)) = map.get(section) {
            for k in deps.keys() {
                out.insert(k.clone());
            }
        }
    }
    out
}

pub(super) fn installed_path(logical: &str) -> Option<&str> {
    let mut last_idx = None;
    let mut byte_pos = 0usize;
    for seg in logical.split('/') {
        if seg == "node_modules" {
            last_idx = Some(byte_pos + seg.len());
        }
        byte_pos += seg.len() + 1;
    }
    let after = last_idx? + 1;
    if after <= logical.len() {
        Some(&logical[after..])
    } else {
        None
    }
}

pub(super) fn is_valid_ident_start_lower(text: &str) -> bool {
    text.chars().next().is_some_and(|c| c.is_ascii_lowercase())
}

pub(super) fn key_file_start(file: &str, start: u32) -> String {
    format!("{file}\0{start}")
}

pub(super) fn engine_loc(span: &Span) -> EngineLocation {
    EngineLocation {
        file: span.file.clone(),
        line: span.line,
        column: span.column,
        end_line: Some(span.end_line),
        end_column: Some(span.end_column),
    }
}
