use std::collections::HashSet;

use indexmap::{IndexMap, IndexSet};
use serde_json::Value;

use archlens_core::js::{is_js_space, js_trim, path_join, path_normalize, utf16_len};

use super::paths::{
    BUILD_DIR_RE, CHECK_SCRIPT_NAME_RE, PACKAGE_MANAGER_RE, PLAYWRIGHT_FILE_RE,
    SCRIPT_EXTENSION_RE, cmp_ci, is_within, matches_ignoring_case,
};
use super::workspace::{entries, package_dir, parse_package_json};

fn check_rank(name: &str) -> u8 {
    match name {
        "format:check" => 0,
        "lint" => 1,
        _ if name.starts_with("lint:") => 2,
        "check:context" => 3,
        "typecheck" => 4,
        "check:fast" => 5,
        "check" => 6,
        "test" => 7,
        _ => 8,
    }
}

/// The root package's manager and check scripts.
pub(super) fn collect_root_check_commands(
    package_jsons: &IndexMap<String, String>,
) -> (Option<String>, Vec<String>) {
    let content = package_jsons.get("package.json").or_else(|| {
        package_jsons
            .iter()
            .min_by(|a, b| cmp_ci(a.0, b.0))
            .map(|(_, content)| content)
    });
    let Some(parsed) = content.and_then(|c| parse_package_json(c)) else {
        return (None, Vec::new());
    };
    let package_manager = parsed
        .get("packageManager")
        .and_then(Value::as_str)
        .map(|pm| js_trim(pm.split('@').next().unwrap_or("")))
        .filter(|pm| PACKAGE_MANAGER_RE.is_match(pm))
        .map(str::to_string);
    let mut names: Vec<String> = entries(parsed.get("scripts"))
        .into_iter()
        .filter(|(name, script)| {
            script.is_string()
                && matches_ignoring_case(&CHECK_SCRIPT_NAME_RE, name)
                // The TypeScript pattern rules `check:full…` out with a lookahead.
                && !is_full_check(name)
        })
        .map(|(name, _)| name)
        .collect();
    if names.iter().any(|n| n == "format:check") {
        names.retain(|n| n != "format");
    }
    names.sort_by(|a, b| check_rank(a).cmp(&check_rank(b)).then_with(|| cmp_ci(a, b)));
    (package_manager, names)
}

/// `/^check:full\b/i`.
fn is_full_check(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower
        .strip_prefix("check:full")
        .is_some_and(|rest| !rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_'))
}

/// `token.replace(/^['"]|['"]$/g, '')`.
fn unquote_token(token: &str) -> &str {
    let token = token.strip_prefix(['\'', '"']).unwrap_or(token);
    token.strip_suffix(['\'', '"']).unwrap_or(token)
}

pub(super) fn collect_npm_scripts_by_file(
    package_jsons: &IndexMap<String, String>,
    prod_file_set: &HashSet<&str>,
) -> IndexMap<String, Vec<String>> {
    let mut by_file: IndexMap<String, IndexSet<String>> = IndexMap::new();
    let resolve_candidate = |pkg_dir: &str, token: &str| -> Option<String> {
        let unquoted = unquote_token(token);
        let cleaned = unquoted.strip_prefix("./").unwrap_or(unquoted);
        if cleaned.is_empty() || cleaned.starts_with('-') {
            return None;
        }
        let base = if pkg_dir.is_empty() {
            path_normalize(cleaned)
        } else {
            path_join(&[pkg_dir, cleaned])
        };
        let remapped = BUILD_DIR_RE.replace(&base, "${1}src/").into_owned();
        let mut candidates = vec![base.clone()];
        let mut stems = vec![base.as_str()];
        if remapped != base {
            stems.push(&remapped);
        }
        for stem in stems {
            candidates.push(SCRIPT_EXTENSION_RE.replace(stem, ".ts").into_owned());
            candidates.push(SCRIPT_EXTENSION_RE.replace(stem, ".tsx").into_owned());
        }
        candidates
            .into_iter()
            .find(|c| prod_file_set.contains(c.as_str()))
    };

    let mut sorted: Vec<(&String, &String)> = package_jsons.iter().collect();
    sorted.sort_by(|a, b| cmp_ci(a.0, b.0));
    for (pkg_path, content) in sorted {
        let pkg_dir = package_dir(pkg_path);
        let Some(parsed) = parse_package_json(content) else {
            continue;
        };
        for (script_name, command) in entries(parsed.get("scripts")) {
            let Some(command) = command.as_str() else {
                continue;
            };
            for token in command.split(is_js_space) {
                if let Some(matched) = resolve_candidate(pkg_dir, token) {
                    by_file
                        .entry(matched)
                        .or_default()
                        .insert(script_name.clone());
                }
            }
        }
    }
    by_file
        .into_iter()
        .map(|(file, names)| {
            let mut names: Vec<String> = names.into_iter().collect();
            names.sort_by(|a, b| cmp_ci(a, b));
            (file, names)
        })
        .collect()
}

pub(super) fn infer_test_runner(
    test_file: &str,
    package_jsons: &IndexMap<String, String>,
) -> String {
    let mut manifests: Vec<(&str, Value)> = package_jsons
        .iter()
        .filter_map(|(pkg_path, content)| {
            let pkg_dir = package_dir(pkg_path);
            if !pkg_dir.is_empty() && !is_within(test_file, pkg_dir) {
                return None;
            }
            Some((pkg_dir, parse_package_json(content)?))
        })
        .collect();
    manifests.sort_by(|a, b| {
        utf16_len(b.0)
            .cmp(&utf16_len(a.0))
            .then_with(|| cmp_ci(a.0, b.0))
    });
    let all_scripts: Vec<(String, &Value)> = manifests
        .iter()
        .flat_map(|(_, parsed)| {
            let mut scripts = entries(parsed.get("scripts"));
            scripts.sort_by(|a, b| cmp_ci(&a.0, &b.0));
            scripts
        })
        .collect();
    let script_with = |needle: &str| {
        all_scripts
            .iter()
            .find(|(_, v)| v.as_str().is_some_and(|v| v.contains(needle)))
            .map(|(name, _)| name)
    };
    let lower = test_file.to_ascii_lowercase();

    if PLAYWRIGHT_FILE_RE.is_match(&lower) {
        return match script_with("playwright") {
            Some(name) => format!("pnpm {name}"),
            None => format!("npx playwright test {test_file}"),
        };
    }
    if lower.ends_with(".browser.mjs") {
        return match script_with(".browser.mjs") {
            Some(name) => format!("npm run {name}"),
            None => format!("node --test {test_file}"),
        };
    }
    let test_script = manifests
        .first()
        .and_then(|(_, parsed)| parsed.get("scripts")?.get("test")?.as_str());
    if let Some(script) = test_script {
        if script.contains("node --test") {
            return format!("node --test {test_file}");
        }
        if script.contains("vitest") {
            return format!("npx vitest run {test_file}");
        }
        if script.contains("jest") {
            return format!("npx jest {test_file}");
        }
    }
    if lower.ends_with(".mjs") {
        return format!("node --test {test_file}");
    }
    for script in all_scripts.iter().filter_map(|(_, v)| v.as_str()) {
        if script.contains("vitest") {
            return format!("npx vitest run {test_file}");
        }
        if script.contains("jest") {
            return format!("npx jest {test_file}");
        }
    }
    format!("pnpm test {test_file}")
}
