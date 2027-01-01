use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;
use serde_json::Value;

use archlens_core::js::{js_trim, json_parse, object_entries};

use super::paths::collapse_spaces;
use super::paths::{AS_RE, COMMENT_RE, DEFAULT_IMPORT_RE, LEADING_TYPE_RE, NAMED_IMPORTS_RE};

/// The parsed manifest, or `None` for one that is not JSON.
pub(super) fn parse_package_json(content: &str) -> Option<Value> {
    json_parse(content).ok()
}

/// `Object.entries(value ?? {})` for a parsed object or array.
pub(super) fn entries(value: Option<&Value>) -> Vec<(String, &Value)> {
    match value {
        Some(Value::Object(map)) => object_entries(map)
            .into_iter()
            .map(|(k, v)| (k.clone(), v))
            .collect(),
        Some(Value::Array(items)) => items
            .iter()
            .enumerate()
            .map(|(i, v)| (i.to_string(), v))
            .collect(),
        _ => Vec::new(),
    }
}

/// The directory of a `package.json` path, empty for the repository root.
pub(super) fn package_dir(pkg_path: &str) -> &str {
    pkg_path.strip_suffix("/package.json").unwrap_or("")
}

pub(super) fn build_workspace_deps<'a>(
    package_jsons: &'a IndexMap<String, String>,
    roots: &'a [String],
) -> HashMap<&'a str, HashSet<&'a str>> {
    let mut name_by_root: HashMap<String, &str> = HashMap::new();
    let mut deps_by_root: HashMap<&str, Vec<String>> = HashMap::new();
    for (pkg_path, content) in package_jsons {
        let root = package_dir(pkg_path);
        let Some(parsed) = parse_package_json(content).filter(|p| !p.is_null()) else {
            continue;
        };
        if let Some(name) = parsed.get("name").and_then(Value::as_str) {
            name_by_root.insert(name.to_string(), root);
        }
        let deps = ["dependencies", "devDependencies", "peerDependencies"]
            .iter()
            .flat_map(|key| entries(parsed.get(key)))
            .map(|(name, _)| name)
            .collect();
        deps_by_root.insert(root, deps);
    }
    std::iter::once("")
        .chain(roots.iter().map(String::as_str))
        .map(|r| {
            let mut allowed = HashSet::from([r, ""]);
            for dep in deps_by_root.get(r).into_iter().flatten() {
                if let Some(&dep_root) = name_by_root.get(dep) {
                    allowed.insert(dep_root);
                }
            }
            (r, allowed)
        })
        .collect()
}

pub(super) fn extract_imported_symbols(raw_text: &str) -> Vec<String> {
    let mut names = Vec::new();
    let without_comments = COMMENT_RE.replace_all(raw_text, " ");
    let collapsed = collapse_spaces(&without_comments);
    let header = js_trim(&collapsed);
    if let Some(body) = NAMED_IMPORTS_RE.captures(header).and_then(|c| c.get(1)) {
        for part in body.as_str().split(',') {
            let cleaned = js_trim(&LEADING_TYPE_RE.replace(js_trim(part), "")).to_string();
            if cleaned.is_empty() {
                continue;
            }
            if let Some(original) = AS_RE.split(&cleaned).next().map(js_trim)
                && !original.is_empty()
            {
                names.push(original.to_string());
            }
        }
    }
    if let Some(name) = DEFAULT_IMPORT_RE.captures(header).and_then(|c| c.get(1))
        && name.as_str() != "type"
    {
        names.push(name.as_str().to_string());
    }
    names
}
