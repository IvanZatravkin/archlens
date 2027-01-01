use serde_json::Value;

use crate::connectors::model::{FRAME_ACCESS_MODES, FRAME_LOAD_OPS};
use crate::glob_set::GlobSet;
use crate::js::{json_stringify, utf16_len};
use crate::js_regex::UserPattern;
use crate::model::WgslConfig;
use crate::util::assert_path;
use crate::validate::{
    as_object, assert_allowed_keys, assert_non_empty_string, assert_one_of, assert_optional_string,
    assert_string_array,
};

/// `^[A-Za-z_$][\w$]*$`, without `$` for a Rust identifier.
pub(super) fn is_identifier(s: &str, dollar: bool) -> bool {
    let allowed = |c: char| c.is_ascii_alphabetic() || c == '_' || (dollar && c == '$');
    let mut chars = s.chars();
    chars.next().is_some_and(allowed) && chars.all(|c| allowed(c) || c.is_ascii_digit())
}

fn assert_safe_repo_relative_path(file: &str, where_: &str) -> Result<(), String> {
    assert_path(file)?;
    if file.split('/').any(|seg| matches!(seg, "." | ".." | "")) {
        return Err(format!(
            "{where_} must be a normalized repository-relative path: {}",
            json_stringify(&Value::from(file))
        ));
    }
    Ok(())
}

pub(super) fn validate_wgsl_config(value: &Value) -> Result<(), String> {
    let obj = as_object(Some(value), "wgsl")?;
    assert_allowed_keys(obj, &["compose"], "wgsl")?;
    let Some(compose) = obj.get("compose") else {
        return Ok(());
    };
    let compose = compose
        .as_array()
        .filter(|a| a.len() <= 64)
        .ok_or("wgsl.compose must be an array of at most 64 rules")?;
    for (i, raw) in compose.iter().enumerate() {
        let where_ = format!("wgsl.compose[{i}]");
        let rule = as_object(Some(raw), &where_)?;
        assert_allowed_keys(rule, &["shaders", "preamble"], &where_)?;
        let shaders = assert_string_array(rule.get("shaders"), &format!("{where_}.shaders"))?;
        if shaders.is_empty() {
            return Err(format!(
                "{where_}.shaders must contain at least 1 nonempty pattern"
            ));
        }
        let preamble = rule
            .get("preamble")
            .and_then(Value::as_array)
            .filter(|a| (1..=16).contains(&a.len()))
            .ok_or_else(|| format!("{where_}.preamble must be an array of 1 to 16 entries"))?;
        for (j, entry) in preamble.iter().enumerate() {
            let p_where = format!("{where_}.preamble[{j}]");
            if entry.is_string() {
                let file = assert_non_empty_string(Some(entry), &p_where)?;
                assert_safe_repo_relative_path(file, &p_where)?;
                continue;
            }
            let p_obj = as_object(Some(entry), &p_where)?;
            assert_allowed_keys(p_obj, &["file", "rustConst"], &p_where)?;
            let file_where = format!("{p_where}.file");
            let file = assert_non_empty_string(p_obj.get("file"), &file_where)?;
            assert_safe_repo_relative_path(file, &file_where)?;
            if let Some(rc) = p_obj.get("rustConst") {
                let rc = assert_non_empty_string(Some(rc), &format!("{p_where}.rustConst"))?;
                if !is_identifier(rc, false) {
                    return Err(format!(
                        "{p_where}.rustConst must be a valid Rust identifier"
                    ));
                }
                if !file.ends_with(".rs") {
                    return Err(format!("{p_where}.rustConst requires a .rs file"));
                }
            }
        }
        check_shader_patterns(i, &shaders)?;
    }
    Ok(())
}

/// A pattern that can't be matched as TypeScript matches it is refused, never matched differently.
fn check_shader_patterns(rule: usize, shaders: &[String]) -> Result<(), String> {
    GlobSet::new(shaders).map(drop).map_err(|refused| {
        format!(
            "wgsl.compose[{rule}].shaders pattern {} cannot be used: {}",
            Value::String(refused.pattern),
            refused.reason
        )
    })
}

// @topic schema-validation
/// The config check of shader patterns, for rules a saved review carries.
pub fn check_wgsl_patterns(config: &WgslConfig) -> Result<(), String> {
    (config.compose.iter().flatten().enumerate())
        .try_for_each(|(i, rule)| check_shader_patterns(i, &rule.shaders))
}

pub(super) fn validate_frame_config(value: &Value) -> Result<(), String> {
    let obj = as_object(Some(value), "frame")?;
    assert_allowed_keys(obj, &["callShapes"], "frame")?;
    let Some(shapes) = obj.get("callShapes") else {
        return Ok(());
    };
    let shapes = shapes
        .as_array()
        .filter(|a| a.len() <= 128)
        .ok_or("frame.callShapes must be an array of at most 128 entries")?;
    for (i, raw) in shapes.iter().enumerate() {
        let where_ = format!("frame.callShapes[{i}]");
        let entry = as_object(Some(raw), &where_)?;
        assert_allowed_keys(
            entry,
            &["mode", "direction", "pattern", "match", "loadOp", "label"],
            &where_,
        )?;
        if let Some(mode) = entry.get("mode") {
            assert_one_of(Some(mode), &FRAME_ACCESS_MODES, &format!("{where_}.mode"))?;
        }
        if let Some(direction) = entry.get("direction") {
            let where_ = format!("{where_}.direction");
            assert_one_of(Some(direction), &["read", "write"], &where_)?;
        }
        if !entry.contains_key("mode") && !entry.contains_key("direction") {
            return Err(format!("{where_} must specify mode or direction"));
        }
        let pattern = assert_non_empty_string(entry.get("pattern"), &format!("{where_}.pattern"))?;
        if utf16_len(pattern) > 200 {
            return Err(format!("{where_}.pattern exceeds 200 characters"));
        }
        let kind = match entry.get("match") {
            Some(m) => assert_one_of(Some(m), &["substring", "regex"], &format!("{where_}.match"))?,
            None => "substring",
        };
        if kind == "regex"
            && let Err(reason) = UserPattern::new(pattern)
        {
            return Err(format!(
                "{where_}.pattern /{pattern}/ cannot be used: {reason}"
            ));
        }
        if let Some(load_op) = entry.get("loadOp") {
            assert_one_of(Some(load_op), &FRAME_LOAD_OPS, &format!("{where_}.loadOp"))?;
        }
        assert_optional_string(entry.get("label"), &format!("{where_}.label"))?;
    }
    Ok(())
}
