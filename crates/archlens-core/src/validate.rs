//! Mirrors `src/core/validate.ts`: runtime checks on parsed data. `None` is JavaScript's
//! `undefined`, so a `null` in the input is still refused where only absence is allowed.

use indexmap::IndexMap;
use serde_json::{Map, Value};

use crate::js::{js_trim, number_to_string, object_entries};

/// `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

// @topic schema-validation
/// The number `value` holds, if `Number.isSafeInteger(value)`. `1.0` counts, as it does there.
pub fn safe_integer(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|n| n.fract() == 0.0 && n.abs() <= MAX_SAFE_INTEGER)
}

// @topic schema-validation
pub fn as_object<'a>(
    value: Option<&'a Value>,
    where_: &str,
) -> Result<&'a Map<String, Value>, String> {
    value
        .and_then(Value::as_object)
        .ok_or_else(|| format!("{where_} must be a JSON object"))
}

// @topic schema-validation
pub fn assert_allowed_keys(
    obj: &Map<String, Value>,
    allowed: &[&str],
    where_: &str,
) -> Result<(), String> {
    match object_entries(obj)
        .into_iter()
        .find(|(key, _)| !allowed.contains(&key.as_str()))
    {
        Some((key, _)) => Err(format!("Unknown {where_} key: {key}")),
        None => Ok(()),
    }
}

// @topic schema-validation
pub fn assert_non_empty_string<'a>(
    value: Option<&'a Value>,
    where_: &str,
) -> Result<&'a str, String> {
    value
        .and_then(Value::as_str)
        .filter(|s| !js_trim(s).is_empty() && !s.contains('\0'))
        .ok_or_else(|| format!("{where_} must be a nonempty string"))
}

// @topic schema-validation
pub fn assert_optional_string<'a>(
    value: Option<&'a Value>,
    where_: &str,
) -> Result<Option<&'a str>, String> {
    value
        .map(|v| assert_non_empty_string(Some(v), where_))
        .transpose()
}

// @topic schema-validation
pub fn assert_string_array(value: Option<&Value>, where_: &str) -> Result<Vec<String>, String> {
    let items = value
        .and_then(Value::as_array)
        .ok_or_else(|| format!("{where_} must be an array"))?;
    items
        .iter()
        .enumerate()
        .map(|(i, item)| {
            assert_non_empty_string(Some(item), &format!("{where_}[{i}]")).map(str::to_string)
        })
        .collect()
}

// @topic schema-validation
pub fn assert_optional_string_array(
    value: Option<&Value>,
    where_: &str,
) -> Result<Option<Vec<String>>, String> {
    value
        .map(|v| assert_string_array(Some(v), where_))
        .transpose()
}

// @topic schema-validation
pub fn assert_boolean(value: Option<&Value>, where_: &str) -> Result<bool, String> {
    value
        .and_then(Value::as_bool)
        .ok_or_else(|| format!("{where_} must be a boolean"))
}

// @topic schema-validation
/// Pass `f64::NEG_INFINITY` and `f64::INFINITY` for the bounds the caller leaves out.
pub fn assert_finite_number(
    value: Option<&Value>,
    where_: &str,
    min: f64,
    max: f64,
) -> Result<f64, String> {
    value
        .and_then(Value::as_f64)
        .filter(|&n| n.is_finite() && n >= min && n <= max)
        .ok_or_else(|| {
            format!(
                "{where_} must be a finite number in [{}, {}]",
                number_to_string(min),
                number_to_string(max)
            )
        })
}

// @topic schema-validation
pub fn assert_non_negative_int(value: Option<&Value>, where_: &str) -> Result<f64, String> {
    safe_integer(value)
        .filter(|&n| n >= 0.0)
        .ok_or_else(|| format!("{where_} must be a non-negative integer"))
}

// @topic schema-validation
pub fn assert_unit_share(value: Option<&Value>, where_: &str) -> Result<f64, String> {
    assert_finite_number(value, where_, 0.0, 1.0)
}

// @topic schema-validation
pub fn assert_one_of<'a>(
    value: Option<&'a Value>,
    allowed: &[&str],
    where_: &str,
) -> Result<&'a str, String> {
    value
        .and_then(Value::as_str)
        .filter(|s| allowed.contains(s))
        .ok_or_else(|| format!("{where_} must be one of {}", allowed.join(", ")))
}

// @topic schema-validation
pub fn assert_optional_string_record(
    value: Option<&Value>,
    where_: &str,
) -> Result<Option<IndexMap<String, String>>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    object_entries(as_object(Some(value), where_)?)
        .into_iter()
        .map(|(key, item)| {
            if js_trim(key).is_empty() || key.contains('\0') {
                return Err(format!("{where_} key must be a nonempty string"));
            }
            let item = assert_non_empty_string(Some(item), &format!("{where_}.{key}"))?;
            Ok((key.clone(), item.to_string()))
        })
        .collect::<Result<_, _>>()
        .map(Some)
}

#[cfg(test)]
mod tests {
    //! Expected values are what `dist` of `src/core/validate.ts` does for the same inputs.
    use super::*;
    use serde_json::json;

    #[test]
    fn integers_and_bounds_follow_javascript_numbers() {
        assert_eq!(assert_non_negative_int(Some(&json!(2.0)), "n"), Ok(2.0));
        assert_eq!(
            assert_non_negative_int(Some(&json!(9_007_199_254_740_992_u64)), "n"),
            Err("n must be a non-negative integer".to_string())
        );
        assert_eq!(
            assert_finite_number(Some(&json!("1")), "n", 0.0, f64::INFINITY),
            Err("n must be a finite number in [0, Infinity]".to_string())
        );
    }
}
