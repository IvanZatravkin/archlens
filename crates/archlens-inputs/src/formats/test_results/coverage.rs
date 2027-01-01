use archlens_core::js::{js_cmp, locale_compare, object_entries, to_js_string, to_number};
use indexmap::{IndexMap, IndexSet};
use serde_json::Value;

use super::input::{Captured, TestResultsRawInput, filled, is_object, resolve_repo_path};

/// The values `for (const x of value)` visits; `name` is the expression TypeScript iterates.
fn iterate(value: &Value, name: &str) -> Result<Vec<Value>, String> {
    match value {
        Value::Array(items) => Ok(items.clone()),
        Value::String(s) => Ok(s.chars().map(|c| Value::String(c.to_string())).collect()),
        _ => Err(format!("{name} is not iterable")),
    }
}

/// `Object.entries` of a value that is not `null`.
fn entries(value: &Value) -> Vec<(String, Value)> {
    let indexed = |items: Vec<Value>| {
        items
            .into_iter()
            .enumerate()
            .map(|(i, v)| (i.to_string(), v))
            .collect()
    };
    match value {
        Value::Object(map) => object_entries(map)
            .into_iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
        Value::Array(items) => indexed(items.clone()),
        Value::String(s) => indexed(s.chars().map(|c| Value::String(c.to_string())).collect()),
        _ => Vec::new(),
    }
}

/// `value > 0`.
fn positive(value: &Value) -> bool {
    let number = match value {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::String(s) => to_number(s),
        Value::Array(_) => to_number(&to_js_string(value)),
        Value::Null | Value::Object(_) => return false,
    };
    number > 0.0
}

/// `object.key` on a value that may be `null` or missing, which throws.
fn member<'a>(value: Option<&'a Value>, key: &str) -> Result<Option<&'a Value>, String> {
    match value {
        None => Err(format!(
            "Cannot read properties of undefined (reading '{key}')"
        )),
        Some(Value::Null) => Err(format!("Cannot read properties of null (reading '{key}')")),
        Some(value) => Ok(value.get(key)),
    }
}

/// `value.some(test)`, where `value` is the expression `name`.
fn some(
    value: Option<&Value>,
    name: &str,
    test: impl Fn(&Value) -> Result<bool, String>,
) -> Result<bool, String> {
    match value {
        Some(Value::Array(items)) => {
            for item in items {
                if test(item)? {
                    return Ok(true);
                }
            }
            Ok(false)
        }
        None => Err("Cannot read properties of undefined (reading 'some')".to_string()),
        Some(Value::Null) => Err("Cannot read properties of null (reading 'some')".to_string()),
        Some(_) => Err(format!("{name}.some is not a function")),
    }
}

/// The URL of a V8 script entry that ran, outside Node and installed packages.
fn executed_script_url(script: &Value) -> Result<Option<&str>, String> {
    if script.is_null() {
        member(Some(script), "url")?;
    }
    let url = match script.get("url") {
        None | Some(Value::Null | Value::Bool(false)) => return Ok(None),
        Some(Value::Number(n)) if n.as_f64() == Some(0.0) => return Ok(None),
        Some(Value::String(url)) => url,
        Some(_) => return Err("s.url.startsWith is not a function".to_string()),
    };
    if url.is_empty() || url.starts_with("node:") || url.contains("node_modules/") {
        return Ok(None);
    }
    let executed = some(script.get("functions"), "s.functions", |function| {
        let ranges = member(Some(function), "ranges")?;
        some(ranges, "fn.ranges", |range| {
            Ok(member(Some(range), "count")?.is_some_and(positive))
        })
    })?;
    Ok(executed.then_some(url.as_str()))
}

pub(super) type TestToFiles = IndexMap<String, Vec<String>>;

/// `None` when no per-test map was supplied.
pub(super) fn build_test_to_files_map(
    input: &TestResultsRawInput,
    root_dir: Option<&str>,
    captured: &Captured,
) -> Result<Option<TestToFiles>, String> {
    let mut out: IndexMap<String, IndexSet<String>> = IndexMap::new();
    let mut add_pair = |raw_test: &str, raw_target: &Value| -> Result<(), String> {
        let test = resolve_repo_path(raw_test, root_dir, captured);
        let Some(target) = raw_target.as_str() else {
            return Err(if raw_target.is_null() {
                "Cannot read properties of null (reading 'replace')".to_string()
            } else {
                "value.replace is not a function".to_string()
            });
        };
        let file = resolve_repo_path(target, root_dir, captured);
        if !test.is_empty() && !file.is_empty() && !file.contains("node_modules/") {
            out.entry(test).or_default().insert(file);
        }
        Ok(())
    };

    if let Some(map) = &input.per_test_files {
        for (test_file, targets) in object_entries(map) {
            for target in iterate(targets, "targets")? {
                add_pair(test_file, &target)?;
            }
        }
    }

    if let Some(map) = &input.per_test_istanbul {
        for (test_file, coverage) in object_entries(map) {
            if coverage.is_null() {
                return Err("Cannot convert undefined or null to object".to_string());
            }
            for (raw_key, entry) in entries(coverage) {
                if !is_object(&entry) {
                    continue;
                }
                let hit = ["s", "f"].iter().any(|key| {
                    entry
                        .get(key)
                        .is_some_and(|counts| entries(counts).iter().any(|(_, n)| positive(n)))
                });
                if hit {
                    let target = filled(&entry, "path").unwrap_or(&raw_key);
                    add_pair(test_file, &Value::String(target.to_string()))?;
                }
            }
        }
    }

    if let Some(map) = &input.per_test_v8 {
        for (test_file, scripts) in object_entries(map) {
            for script in iterate(scripts, "scripts")? {
                if let Some(url) = executed_script_url(&script)? {
                    add_pair(test_file, &Value::String(url.to_string()))?;
                }
            }
        }
    }

    let supplied = input.per_test_files.is_some()
        || input.per_test_istanbul.is_some()
        || input.per_test_v8.is_some();
    out.sort_by(|a, _, b, _| locale_compare(a, b));
    Ok(supplied.then(|| {
        out.into_iter()
            .map(|(test, files)| {
                let mut files: Vec<String> = files.into_iter().collect();
                files.sort_by(|a, b| js_cmp(a, b));
                (test, files)
            })
            .collect()
    }))
}
