use super::strings::js_trim;
use serde_json::Value;

/// `String(x)`.
pub fn number_to_string(x: f64) -> String {
    ryu_js::Buffer::new().format(x).to_string()
}

/// `String(value)` for a parsed JSON value.
pub fn to_js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => number_to_string(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => to_js_string(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

/// `Number(text)`.
pub fn to_number(text: &str) -> f64 {
    let text = js_trim(text);
    let radix = match text.get(..2) {
        Some("0x" | "0X") => Some(16),
        Some("0o" | "0O") => Some(8),
        Some("0b" | "0B") => Some(2),
        _ => None,
    };
    if let Some(radix) = radix {
        let digits = &text[2..];
        if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
            return f64::NAN;
        }
        // Converting the exact integer rounds once, as JavaScript does.
        return u128::from_str_radix(digits, radix).map_or_else(
            |_| {
                digits
                    .chars()
                    .filter_map(|c| c.to_digit(radix))
                    .fold(0.0, |x, d| x * f64::from(radix) + f64::from(d))
            },
            |n| n as f64,
        );
    }
    match text {
        "" => 0.0,
        "Infinity" | "+Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        // Rust also reads "inf" and "nan", which are not numbers here.
        _ if text
            .bytes()
            .all(|b| b.is_ascii_digit() || b".eE+-".contains(&b)) =>
        {
            text.parse().unwrap_or(f64::NAN)
        }
        _ => f64::NAN,
    }
}

/// `x.toFixed(digits)`, `digits` at most 100.
pub fn to_fixed(x: f64, digits: u32) -> String {
    ryu_js::Buffer::new()
        .format_to_fixed(x, digits.min(100) as u8)
        .to_string()
}

/// `x.toExponential(digits)`; `None` is the argument left out.
pub fn to_exponential(x: f64, digits: Option<u32>) -> String {
    if !x.is_finite() {
        return number_to_string(x);
    }
    let sign = if x < 0.0 { "-" } else { "" };
    let x = x.abs();
    // 800 digits is past the exact decimal expansion of any double, so ties are visible.
    let text = match digits {
        Some(_) => format!("{x:.800e}"),
        None => format!("{x:e}"),
    };
    let (mantissa, exponent) = text.split_once('e').expect("exponential format");
    let mut exponent: i32 = exponent.parse().expect("exponent");
    let mut all: Vec<u8> = mantissa.bytes().filter(u8::is_ascii_digit).collect();
    if let Some(digits) = digits {
        let keep = digits.min(100) as usize + 1;
        let round_up = all[keep] >= b'5';
        all.truncate(keep);
        if round_up {
            match all.iter().rposition(|&d| d != b'9') {
                Some(i) => {
                    all[i] += 1;
                    all[i + 1..].fill(b'0');
                }
                None => {
                    all.fill(b'0');
                    all[0] = b'1';
                    exponent += 1;
                }
            }
        }
    }
    let mut out = format!("{sign}{}", all[0] as char);
    if all.len() > 1 {
        out.push('.');
        out.extend(all[1..].iter().map(|&d| d as char));
    }
    format!("{out}e{exponent:+}")
}

/// `Math.hypot(x, y)` as V8 computes it, which can differ from libm's in the last bit.
pub fn math_hypot(x: f64, y: f64) -> f64 {
    let values = [x.abs(), y.abs()];
    let max = values[0].max(values[1]);
    if max == f64::INFINITY || max == 0.0 {
        return max;
    }
    let (mut sum, mut compensation) = (0.0, 0.0);
    for value in values {
        let n = value / max;
        let summand = n * n - compensation;
        let preliminary = sum + summand;
        compensation = (preliminary - sum) - summand;
        sum = preliminary;
    }
    sum.sqrt() * max
}

/// `Math.round(x)`: ties go toward positive infinity and the sign of zero is kept.
pub fn math_round(x: f64) -> f64 {
    let floor = x.floor();
    let rounded = if x - floor >= 0.5 { floor + 1.0 } else { floor };
    if rounded == 0.0 {
        rounded.copysign(x)
    } else {
        rounded
    }
}
