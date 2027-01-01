pub(super) use archlens_yaml::event_reader::{Event, Parser, ScalarStyle};

pub(super) enum Key {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
}

impl Key {
    /// Core-schema resolution of a key scalar.
    pub(super) fn resolve(value: String, plain: bool) -> Self {
        if !plain {
            return Key::Str(value);
        }
        match value.as_str() {
            "" | "~" | "null" | "Null" | "NULL" => return Key::Null,
            "true" | "True" | "TRUE" => return Key::Bool(true),
            "false" | "False" | "FALSE" => return Key::Bool(false),
            ".nan" | ".NaN" | ".NAN" => return Key::Num(f64::NAN),
            _ => {}
        }
        let unsigned = value.strip_prefix(['-', '+']).unwrap_or(&value);
        if matches!(unsigned, ".inf" | ".Inf" | ".INF") {
            let sign = if value.starts_with('-') { -1.0 } else { 1.0 };
            return Key::Num(sign * f64::INFINITY);
        }
        for (prefix, radix) in [("0x", 16), ("0o", 8)] {
            if let Some(digits) = value.strip_prefix(prefix)
                && let Ok(number) = u128::from_str_radix(digits, radix)
                && !digits.starts_with('+')
            {
                return Key::Num(number as f64);
            }
        }
        let numeric = unsigned.starts_with(|c: char| c.is_ascii_digit() || c == '.')
            && unsigned
                .chars()
                .all(|c| c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-'));
        match value.parse::<f64>() {
            Ok(number) if numeric => Key::Num(number),
            _ => Key::Str(value),
        }
    }

    /// `String(value)`.
    pub(super) fn text(&self) -> String {
        match self {
            Key::Null => "null".into(),
            Key::Bool(value) => value.to_string(),
            Key::Num(value) => ryu_js::Buffer::new().format(*value).to_string(),
            Key::Str(value) => value.clone(),
        }
    }

    /// yaml's `===` between two scalar keys.
    pub(super) fn same(&self, other: &Self) -> bool {
        match (self, other) {
            (Key::Null, Key::Null) => true,
            (Key::Bool(a), Key::Bool(b)) => a == b,
            (Key::Num(a), Key::Num(b)) => a == b,
            (Key::Str(a), Key::Str(b)) => a == b,
            _ => false,
        }
    }
}
