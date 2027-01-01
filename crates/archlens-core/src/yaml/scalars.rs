use super::Value;
use regex::Regex;
use std::sync::LazyLock;

pub(super) const CORE: &str = "tag:yaml.org,2002:";

/// Core-schema resolution. An explicit core tag resolves only a value its own type matches.
pub(super) fn resolve(value: String, tag: Option<&str>, plain: bool) -> Value {
    let resolved = match tag {
        None if plain => resolve_null(&value)
            .or_else(|| resolve_bool(&value))
            .or_else(|| resolve_int(&value))
            .or_else(|| resolve_float(&value)),
        None => None,
        Some(tag) => match tag.strip_prefix(CORE) {
            Some("null") => resolve_null(&value),
            Some("bool") => resolve_bool(&value),
            Some("int") => resolve_int(&value),
            Some("float") => resolve_float(&value),
            _ => None,
        },
    };
    resolved.unwrap_or(Value::Str(value))
}

fn resolve_null(value: &str) -> Option<Value> {
    matches!(value, "" | "~" | "null" | "Null" | "NULL").then_some(Value::Null)
}

fn resolve_bool(value: &str) -> Option<Value> {
    match value {
        "true" | "True" | "TRUE" => Some(Value::Bool(true)),
        "false" | "False" | "FALSE" => Some(Value::Bool(false)),
        _ => None,
    }
}

fn resolve_int(value: &str) -> Option<Value> {
    let radix = |digits: &str, radix: u32| {
        (!digits.is_empty() && digits.chars().all(|c| c.is_digit(radix))).then(|| {
            // Rounded once, from the exact integer; only one too long for `u128` is summed.
            let number = u128::from_str_radix(digits, radix).map_or_else(
                |_| {
                    digits.chars().fold(0.0, |total, c| {
                        total * f64::from(radix) + f64::from(c.to_digit(radix).unwrap_or_default())
                    })
                },
                |exact| exact as f64,
            );
            Value::Num(number)
        })
    };
    if let Some(digits) = value.strip_prefix("0x") {
        return radix(digits, 16);
    }
    if let Some(digits) = value.strip_prefix("0o") {
        return radix(digits, 8);
    }
    let digits = value.strip_prefix(['-', '+']).unwrap_or(value);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    value.parse().ok().map(Value::Num)
}

fn resolve_float(value: &str) -> Option<Value> {
    static SPECIAL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:[-+]?\.(?:inf|Inf|INF)|\.nan|\.NaN|\.NAN)$").expect("static regex")
    });
    static DECIMAL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"^[-+]?(?:(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)[eE][-+]?[0-9]+|\.[0-9]+|[0-9]+\.[0-9]*)$",
        )
        .expect("static regex")
    });
    if SPECIAL.is_match(value) {
        let number = if value.to_ascii_lowercase().ends_with("nan") {
            f64::NAN
        } else if value.starts_with('-') {
            f64::NEG_INFINITY
        } else {
            f64::INFINITY
        };
        return Some(Value::Num(number));
    }
    if !DECIMAL.is_match(value) {
        return None;
    }
    value.parse().ok().map(Value::Num)
}
