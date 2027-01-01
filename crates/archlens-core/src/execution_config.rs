//! Mirrors `src/execution/config.ts`. The accepted object is handed back as it was written.

use serde_json::{Map, Value};

use crate::js::{js_trim, json_stringify, utf16_len};
use crate::util::assert_path;
use crate::validate::{assert_allowed_keys, safe_integer};

const KINDS: [&str; 6] = [
    "browser-main",
    "node-main",
    "dedicated-worker",
    "shared-worker",
    "node-worker",
    "unknown",
];

fn object<'a>(v: Option<&'a Value>, where_: &str) -> Result<&'a Map<String, Value>, String> {
    v.and_then(Value::as_object)
        .ok_or_else(|| format!("{where_} must be an object"))
}

fn string<'a>(v: Option<&'a Value>, where_: &str) -> Result<&'a str, String> {
    v.and_then(Value::as_str)
        .filter(|s| !js_trim(s).is_empty() && utf16_len(s) <= 500)
        .ok_or_else(|| format!("{where_} must be a nonempty string (at most 500 characters)"))
}

fn integer_in(v: Option<&Value>, min: f64, max: f64) -> bool {
    safe_integer(v).is_some_and(|n| n >= min && n <= max)
}

// @topic schema-validation
pub fn validate_execution_config(value: Option<&Value>) -> Result<&Map<String, Value>, String> {
    let v = object(value, "execution")?;
    assert_allowed_keys(
        v,
        &[
            "entries",
            "discoverHtml",
            "callbacks",
            "callbackPresets",
            "maxContexts",
            "maxPasses",
        ],
        "execution",
    )?;
    if v.get("discoverHtml").is_some_and(|b| !b.is_boolean()) {
        return Err("execution.discoverHtml must be boolean".into());
    }
    for k in ["maxContexts", "maxPasses"] {
        if v.get(k).is_some_and(|n| !integer_in(Some(n), 1.0, 512.0)) {
            return Err(format!("execution.{k} must be an integer from 1 to 512"));
        }
    }
    if let Some(entries) = v.get("entries") {
        let entries = entries
            .as_array()
            .filter(|a| a.len() <= 128)
            .ok_or("execution.entries must be an array of at most 128 entries")?;
        for (i, raw) in entries.iter().enumerate() {
            let e = object(Some(raw), &format!("execution.entries[{i}]"))?;
            assert_allowed_keys(e, &["file", "symbol", "kind", "label", "mode"], "entry")?;
            assert_path(string(e.get("file"), "entry.file")?)?;
            let kind = e.get("kind");
            if !kind
                .and_then(Value::as_str)
                .is_some_and(|k| KINDS.contains(&k))
            {
                return Err(format!(
                    "Unsupported execution entry kind {}; use one of {}",
                    kind.map_or_else(|| "undefined".to_string(), json_stringify),
                    KINDS.join(", ")
                ));
            }
            for k in ["symbol", "label", "mode"] {
                if let Some(s) = e.get(k) {
                    string(Some(s), &format!("entry.{k}"))?;
                }
            }
        }
    }
    if let Some(callbacks) = v.get("callbacks") {
        let callbacks = callbacks
            .as_array()
            .filter(|a| a.len() <= 64)
            .ok_or("execution.callbacks must be an array of at most 64 rules")?;
        for raw in callbacks {
            let r = object(Some(raw), "callback rule")?;
            assert_allowed_keys(r, &["module", "export", "argument", "trigger"], "callback")?;
            for k in ["module", "export", "trigger"] {
                string(r.get(k), &format!("callback.{k}"))?;
            }
            if !integer_in(r.get("argument"), 0.0, 32.0) {
                return Err("callback.argument must be 0..32".into());
            }
        }
    }
    // Unique names out of the one known preset leave at most one entry.
    if v.get("callbackPresets").is_some_and(|presets| {
        !presets
            .as_array()
            .is_some_and(|a| a.len() <= 1 && a.iter().all(|p| p == "react"))
    }) {
        return Err("execution.callbackPresets must contain unique known preset names".into());
    }
    Ok(v)
}
