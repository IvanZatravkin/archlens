//! Mirrors `src/diagram/config.ts`.

use serde::Deserialize;
use serde_json::{Map, Value};

use crate::diagram::model::DiagramConfig;
use crate::js::{js_trim, utf16_len};
use crate::util::assert_path;
use crate::validate::assert_allowed_keys;

fn object<'a>(v: Option<&'a Value>, where_: &str) -> Result<&'a Map<String, Value>, String> {
    v.and_then(Value::as_object)
        .ok_or_else(|| format!("{where_} must be an object"))
}

fn strings(v: Option<&Value>, where_: &str) -> Result<(), String> {
    let valid = |p: &Value| {
        p.as_str()
            .is_some_and(|s| !js_trim(s).is_empty() && utf16_len(s) <= 500)
    };
    if v.is_some_and(|v| !v.as_array().is_some_and(|a| a.iter().all(valid))) {
        return Err(format!(
            "{where_} must be an array of nonempty strings (at most 500 characters)"
        ));
    }
    Ok(())
}

fn directory(v: Option<&Value>, where_: &str) -> Result<(), String> {
    let path = v
        .and_then(Value::as_str)
        .filter(|s| !js_trim(s).is_empty())
        .ok_or_else(|| format!("{where_} must be a repository-relative directory"))?;
    assert_path(path)
}

// @topic schema-validation
pub fn validate_diagram_config(value: Option<&Value>) -> Result<DiagramConfig, String> {
    let v = object(value, "diagrams")?;
    assert_allowed_keys(v, &["links", "workerCopies", "helperFolds"], "diagrams")?;
    strings(v.get("links"), "diagrams.links")?;
    if let Some(copies) = v.get("workerCopies") {
        let copies = copies
            .as_array()
            .ok_or("diagrams.workerCopies must be an array")?;
        for raw in copies {
            let p = object(Some(raw), "worker copy premise")?;
            assert_allowed_keys(
                p,
                &["directory", "sourceRoot", "separator", "suffixes"],
                "worker copy premise",
            )?;
            directory(p.get("directory"), "workerCopies.directory")?;
            directory(p.get("sourceRoot"), "workerCopies.sourceRoot")?;
            if !p
                .get("separator")
                .and_then(Value::as_str)
                .is_some_and(|s| utf16_len(s) == 1 && s != "/")
            {
                return Err("workerCopies.separator must be one character other than /".into());
            }
            strings(p.get("suffixes"), "workerCopies.suffixes")?;
        }
    }
    if let Some(folds) = v.get("helperFolds") {
        let h = object(Some(folds), "diagrams.helperFolds")?;
        assert_allowed_keys(h, &["packages", "files"], "diagrams.helperFolds")?;
        strings(h.get("packages"), "helperFolds.packages")?;
        strings(h.get("files"), "helperFolds.files")?;
    }
    DiagramConfig::deserialize(value.unwrap_or(&Value::Null)).map_err(|e| e.to_string())
}
