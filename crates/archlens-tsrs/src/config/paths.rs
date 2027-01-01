use std::collections::{HashMap, HashSet};

use tsrs_core::collections::OrderedMap;
use tsrs_core::tspath;
use tsrs_tsoptions::{CompilerOptionsValue, parse_config_file_text_to_json};

use archlens_engine::posix_path::normalize_segments;

use super::format_ts_diagnostic;
use archlens_types::ts::VIRTUAL_ROOT;

#[derive(Clone, Debug, Default)]
pub(super) struct PathOrigins {
    pub(super) base_url: Option<String>,
    pub(super) paths_base_path: Option<String>,
    pub(super) path_order: Vec<String>,
}

pub(crate) fn strip_virtual_root(path: &str) -> Option<&str> {
    if path == VIRTUAL_ROOT {
        return Some("");
    }
    path.strip_prefix(VIRTUAL_ROOT)
        .and_then(|rest| rest.strip_prefix('/'))
}

pub(crate) fn normalize_posix_path(path: &str) -> String {
    let is_abs = path.starts_with('/');
    let normalized = normalize_segments(path, !is_abs);
    if is_abs {
        format!("/{normalized}")
    } else if normalized.is_empty() {
        ".".to_string()
    } else {
        normalized
    }
}

pub(crate) fn posix_dirname(path: &str) -> String {
    let norm = normalize_posix_path(path);
    if norm == "/" {
        return "/".to_string();
    }
    match norm.rfind('/') {
        Some(0) => "/".to_string(),
        Some(idx) => norm[..idx].to_string(),
        None => ".".to_string(),
    }
}

pub(crate) fn posix_resolve(base: &str, rel: &str) -> String {
    if rel.starts_with('/') {
        normalize_posix_path(rel)
    } else {
        normalize_posix_path(&format!("{base}/{rel}"))
    }
}

/// Parse JSONC config text with the compiler's own parser. Ignores `_errors` because it is only
/// called by `collect_path_origins` after the main config passed syntax checking, matching TS7's
/// `pathOrigins` (which reads `readConfigFile(file).config` without checking `.error`).
fn parse_jsonc_object(
    config_file: &str,
    text: &str,
) -> Option<OrderedMap<String, CompilerOptionsValue>> {
    let (value, _errors) =
        parse_config_file_text_to_json(config_file, tspath::Path::from(config_file), text);
    match value {
        CompilerOptionsValue::Object(map) => Some(map),
        _ => None,
    }
}

/// Return the first syntax/root error reported by `parse_config_file_text_to_json`, matching TS7's
/// `readConfigFile(file).error`.
pub(super) fn read_config_syntax_error(config_file: &str, text: &str) -> Option<String> {
    let (_, errors) =
        parse_config_file_text_to_json(config_file, tspath::Path::from(config_file), text);
    errors.first().map(|d| format_ts_diagnostic(d))
}

fn declared_path_order(
    text: &str,
    paths: &OrderedMap<String, CompilerOptionsValue>,
) -> Vec<String> {
    use tsrs_ast::Kind;
    crate::scanner::with_scanner(text, None, |scanner| {
        let mut order = Vec::new();
        let mut seen = HashSet::new();
        loop {
            let token = scanner.scan();
            if token == Kind::EndOfFile {
                break;
            }
            if token != Kind::StringLiteral {
                continue;
            }
            let key = scanner.token_value();
            if !paths.contains_key(key) || seen.contains(key) {
                continue;
            }
            let mark = scanner.mark();
            let is_array_entry =
                scanner.scan() == Kind::ColonToken && scanner.scan() == Kind::OpenBracketToken;
            scanner.rewind(mark);
            if is_array_entry {
                let owned = key.to_string();
                seen.insert(owned.clone());
                order.push(owned);
            }
        }
        order
    })
}

pub(super) fn collect_path_origins(
    abs_files: &HashMap<String, &str>,
    config_file: &str,
    visited: &mut HashMap<String, PathOrigins>,
) -> PathOrigins {
    if let Some(prev) = visited.get(config_file) {
        return prev.clone();
    }
    visited.insert(config_file.to_string(), PathOrigins::default());
    let Some(text) = abs_files.get(config_file) else {
        return PathOrigins::default();
    };
    let Some(obj) = parse_jsonc_object(config_file, text) else {
        return PathOrigins::default();
    };
    let dir = posix_dirname(config_file);
    let mut result = PathOrigins::default();

    if let Some(extends) = obj.get("extends") {
        let parents: Vec<&str> = match extends {
            CompilerOptionsValue::String(s) => vec![s.as_str()],
            CompilerOptionsValue::Array(arr) => arr
                .iter()
                .filter_map(|v| match v {
                    CompilerOptionsValue::String(s) => Some(s.as_str()),
                    _ => None,
                })
                .collect(),
            CompilerOptionsValue::StringArray(arr) => arr.iter().map(String::as_str).collect(),
            _ => Vec::new(),
        };
        for parent in parents {
            if !parent.starts_with('.') && !parent.starts_with('/') {
                continue;
            }
            let base = posix_resolve(&dir, parent);
            let candidates = [
                base.clone(),
                format!("{base}.json"),
                format!("{base}/tsconfig.json"),
            ];
            if let Some(found) = candidates.into_iter().find(|c| abs_files.contains_key(c)) {
                let p = collect_path_origins(abs_files, &found, visited);
                if p.base_url.is_some() {
                    result.base_url = p.base_url;
                }
                if p.paths_base_path.is_some() {
                    result.paths_base_path = p.paths_base_path;
                    result.path_order = p.path_order;
                }
            }
        }
    }

    if let Some(CompilerOptionsValue::Object(co)) = obj.get("compilerOptions") {
        if let Some(CompilerOptionsValue::String(bu)) = co.get("baseUrl") {
            result.base_url = Some(posix_resolve(&dir, bu));
        }
        if let Some(CompilerOptionsValue::Object(paths)) = co.get("paths") {
            result.paths_base_path = Some(dir);
            result.path_order = declared_path_order(text, paths);
        }
    }

    visited.insert(config_file.to_string(), result.clone());
    result
}
