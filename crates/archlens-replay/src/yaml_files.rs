//! What `archlens_core::yaml` makes of each listed file, for `scripts/rust-yaml-parity.cjs`.

use std::error::Error;
use std::fs;
use std::io::{BufWriter, Write};
use std::path::Path;

use archlens_core::js;
use archlens_core::yaml::{self, Node, Value};
use serde_json::json;

/// Appends the value as `JSON.stringify` writes it.
fn write_json(node: &Node, out: &mut String) {
    let quoted = |text: &str| serde_json::Value::from(text).to_string();
    match &node.value {
        Value::Null => out.push_str("null"),
        Value::Bool(value) => out.push_str(if *value { "true" } else { "false" }),
        Value::Num(value) if value.is_finite() => out.push_str(&js::number_to_string(*value)),
        Value::Num(_) => out.push_str("null"),
        Value::Str(value) => out.push_str(&quoted(value)),
        Value::List(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_json(item, out);
            }
            out.push(']');
        }
        Value::Map(entries) => {
            out.push('{');
            for (i, (key, value)) in entries.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&quoted(key));
                out.push(':');
                write_json(value, out);
            }
            out.push('}');
        }
    }
}

/// Prints one JSON line for each path of `list`, in its order.
pub fn run(list: &Path) -> Result<(), Box<dyn Error>> {
    let mut out = BufWriter::new(std::io::stdout().lock());
    for path in fs::read_to_string(list)?.lines() {
        let text = String::from_utf8_lossy(&fs::read(path)?).into_owned();
        let line = match yaml::parse(&text) {
            Ok(contents) => {
                let mut value = String::new();
                match &contents {
                    Some(node) => write_json(node, &mut value),
                    None => value.push_str("null"),
                }
                json!({ "ok": true, "value": value })
            }
            Err(error) => json!({ "ok": false, "error": error }),
        };
        writeln!(out, "{line}")?;
    }
    out.flush()?;
    Ok(())
}
