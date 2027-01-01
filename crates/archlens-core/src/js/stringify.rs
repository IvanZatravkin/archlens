use super::numbers::number_to_string;
use super::objects::object_entries;
use serde::Serialize;
use serde_json::Value;

// ---- JSON ----

fn write_json(value: &Value, indent: usize, depth: usize, out: &mut String) {
    let newline = |out: &mut String, depth: usize| {
        if indent > 0 {
            out.push('\n');
            out.extend(std::iter::repeat_n(' ', indent * depth));
        }
    };
    let string = |s: &str| serde_json::to_string(s).expect("a string serializes");
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => out.push_str(&number_to_string(n.as_f64().unwrap_or(f64::NAN))),
        Value::String(s) => out.push_str(&string(s)),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                newline(out, depth + 1);
                write_json(item, indent, depth + 1, out);
            }
            if !items.is_empty() {
                newline(out, depth);
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            for (i, (key, item)) in object_entries(map).into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                newline(out, depth + 1);
                out.push_str(&string(key));
                out.push(':');
                if indent > 0 {
                    out.push(' ');
                }
                write_json(item, indent, depth + 1, out);
            }
            if !map.is_empty() {
                newline(out, depth);
            }
            out.push('}');
        }
    }
}

/// `JSON.stringify(value)`.
pub fn json_stringify(value: &Value) -> String {
    json_stringify_pretty(value, 0)
}

/// `JSON.stringify(value, null, indent)`.
pub fn json_stringify_pretty(value: &Value, indent: usize) -> String {
    let mut out = String::new();
    write_json(value, indent.min(10), 0, &mut out);
    out
}

/// A `serde_json` formatter that writes finite floats with JavaScript's `Number::toString`
/// rules (exponents only below `1e-6` or from `1e21`, via `ryu_js`).
struct JsJsonFormatter;

impl serde_json::ser::Formatter for JsJsonFormatter {
    fn write_f64<W: ?Sized + std::io::Write>(
        &mut self,
        writer: &mut W,
        value: f64,
    ) -> std::io::Result<()> {
        writer.write_all(ryu_js::Buffer::new().format(value).as_bytes())
    }

    fn write_f32<W: ?Sized + std::io::Write>(
        &mut self,
        writer: &mut W,
        value: f32,
    ) -> std::io::Result<()> {
        self.write_f64(writer, f64::from(value))
    }
}

/// Serialize any `Serialize` value to `writer` using JavaScript's number notation.
pub fn to_js_json_writer<W: std::io::Write, T: Serialize + ?Sized>(
    writer: W,
    value: &T,
) -> serde_json::Result<()> {
    let mut serializer = serde_json::Serializer::with_formatter(writer, JsJsonFormatter);
    value.serialize(&mut serializer)
}

/// Serialize any `Serialize` value to a compact JSON string using JavaScript's number notation.
pub fn to_js_json_string<T: Serialize + ?Sized>(value: &T) -> serde_json::Result<String> {
    let mut out = Vec::new();
    to_js_json_writer(&mut out, value)?;
    // `tsrs` can pass through invalid UTF-8 bytes for lone surrogates; match `fs::read_to_string`/Node decoding.
    Ok(String::from_utf8_lossy(&out).into_owned())
}
