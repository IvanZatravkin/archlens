//! Mirrors `src/connectors/flows.ts`: the reviewer-authored before/after flows file.

use std::collections::HashSet;

use serde_json::{Map, Value};

use crate::js::number_to_string;
use crate::model::{
    AuthoredAnchor, AuthoredAnchorSpec, AuthoredArrowSpec, AuthoredBoxSpec, AuthoredFlowLaneSpec,
    AuthoredFlowSpec, AuthoredFlowsDocument,
};
use crate::validate::{
    as_object, assert_boolean, assert_finite_number, assert_non_empty_string, assert_one_of,
    assert_optional_string,
};
use crate::yaml;

pub const FLOWS_MAX_INPUT_BYTES: u64 = 1024 * 1024;

const ORIGINS: [&str; 3] = ["decision-ir", "execution-ir", "source-text"];
const CERTAINTIES: [&str; 3] = ["resolved", "possible", "inferred"];
const VARIANTS: [&str; 4] = ["page", "new", "worker", "default"];

type Object = Map<String, Value>;

/// The parsed YAML as JSON. A number JSON cannot hold becomes null, which every field that could
/// receive it refuses with the same message, except `boxes` and `arrows`: those read null as an
/// empty list, so there it becomes `false`, which they refuse.
fn to_value(node: yaml::Node) -> Value {
    match node.value {
        yaml::Value::Null => Value::Null,
        yaml::Value::Bool(b) => Value::Bool(b),
        yaml::Value::Num(n) => Value::from(n),
        yaml::Value::Str(s) => Value::String(s),
        yaml::Value::List(items) => Value::Array(items.into_iter().map(to_value).collect()),
        yaml::Value::Map(map) => Value::Object(
            map.into_iter()
                .map(|(key, node)| {
                    let value = match node.value {
                        yaml::Value::Num(n)
                            if !n.is_finite() && matches!(key.as_str(), "boxes" | "arrows") =>
                        {
                            Value::Bool(false)
                        }
                        _ => to_value(node),
                    };
                    (key, value)
                })
                .collect(),
        ),
    }
}

fn optional(obj: &Object, key: &str, where_: &str) -> Result<Option<String>, String> {
    let text = assert_optional_string(obj.get(key), &format!("{where_}.{key}"))?;
    Ok(text.map(str::to_string))
}

fn required(obj: &Object, key: &str, where_: &str) -> Result<String, String> {
    let text = assert_non_empty_string(obj.get(key), &format!("{where_}.{key}"))?;
    Ok(text.to_string())
}

fn one_of(
    obj: &Object,
    key: &str,
    allowed: &[&str],
    where_: &str,
) -> Result<Option<String>, String> {
    obj.get(key)
        .map(|v| assert_one_of(Some(v), allowed, &format!("{where_}.{key}")).map(str::to_string))
        .transpose()
}

fn positive_integer(obj: &Object, key: &str, where_: &str) -> Result<Option<f64>, String> {
    let Some(value) = obj.get(key) else {
        return Ok(None);
    };
    let where_ = format!("{where_}.{key}");
    let n = assert_finite_number(Some(value), &where_, 1.0, f64::INFINITY)?;
    if n.fract() != 0.0 {
        return Err(format!("{where_} must be an integer"));
    }
    Ok(Some(n))
}

struct Site {
    file: Option<String>,
    line: Option<u32>,
    end_line: Option<u32>,
}

fn read_site(obj: &Object, where_: &str) -> Result<Site, String> {
    let file = optional(obj, "file", where_)?;
    let line = positive_integer(obj, "line", where_)?;
    let end_line = positive_integer(obj, "endLine", where_)?;
    if let (Some(line), Some(end_line)) = (line, end_line)
        && end_line < line
    {
        return Err(format!(
            "{where_}.endLine ({}) must be >= line ({})",
            number_to_string(end_line),
            number_to_string(line)
        ));
    }
    // No source file has more lines than `u32` holds, so a larger number saturates.
    Ok(Site {
        file,
        line: line.map(|n| n as u32),
        end_line: end_line.map(|n| n as u32),
    })
}

fn parse_anchors(raw: Option<&Value>, where_: &str) -> Result<Option<Vec<AuthoredAnchor>>, String> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let items = raw
        .as_array()
        .ok_or_else(|| format!("{where_} must be an array"))?;
    items
        .iter()
        .enumerate()
        .map(|(i, item)| {
            let where_ = format!("{where_}[{i}]");
            if item.is_string() {
                let text = assert_non_empty_string(Some(item), &where_)?;
                return Ok(AuthoredAnchor::Text(text.to_string()));
            }
            let o = as_object(Some(item), &where_)?;
            let label = optional(o, "label", &where_)?;
            let symbol = optional(o, "symbol", &where_)?;
            let Site {
                file,
                line,
                end_line,
            } = read_site(o, &where_)?;
            if file.is_none() && symbol.is_none() {
                return Err(format!("{where_} requires file or symbol"));
            }
            Ok(AuthoredAnchor::Spec(AuthoredAnchorSpec {
                label,
                symbol,
                file,
                line,
                end_line,
            }))
        })
        .collect::<Result<_, String>>()
        .map(Some)
}

/// `raw ?? []`, which must then be an array.
fn marks<'a>(obj: &'a Object, key: &str, where_: &str) -> Result<&'a [Value], String> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(&[]),
        Some(Value::Array(items)) => Ok(items),
        Some(_) => Err(format!("{where_}.{key} must be an array")),
    }
}

fn parse_lane(raw: Option<&Value>, where_: &str) -> Result<AuthoredFlowLaneSpec, String> {
    let o = as_object(raw, where_)?;
    let mut seen = HashSet::new();
    // Boxes and arrows share one id space.
    let mut mark_id = |x: &Object, at: &str| -> Result<String, String> {
        let id = required(x, "id", at)?;
        if !seen.insert(id.clone()) {
            return Err(format!("{at}: duplicate mark id {id}"));
        }
        Ok(id)
    };
    let boxes = marks(o, "boxes", where_)?
        .iter()
        .enumerate()
        .map(|(i, b)| {
            let w = format!("{where_}.boxes[{i}]");
            let x = as_object(Some(b), &w)?;
            let subtitle = optional(x, "subtitle", &w)?;
            let symbol = optional(x, "symbol", &w)?;
            let id = mark_id(x, &w)?;
            let title = required(x, "title", &w)?;
            let variant = one_of(x, "variant", &VARIANTS, &w)?;
            let site = read_site(x, &w)?;
            Ok::<_, String>(AuthoredBoxSpec {
                id,
                title,
                subtitle,
                variant,
                symbol,
                file: site.file,
                line: site.line,
                end_line: site.end_line,
                origin: None,
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    let arrows = marks(o, "arrows", where_)?
        .iter()
        .enumerate()
        .map(|(i, a)| {
            let w = format!("{where_}.arrows[{i}]");
            let x = as_object(Some(a), &w)?;
            let callee = optional(x, "callee", &w)?;
            let evidence = optional(x, "evidence", &w)?;
            let caption = optional(x, "caption", &w)?;
            let id = mark_id(x, &w)?;
            let from_mark_id = required(x, "fromMarkId", &w)?;
            let to_mark_id = required(x, "toMarkId", &w)?;
            let site = read_site(x, &w)?;
            let origin = one_of(x, "origin", &ORIGINS, &w)?;
            let certainty = one_of(x, "certainty", &CERTAINTIES, &w)?;
            let bidirectional = x
                .get("bidirectional")
                .map(|v| assert_boolean(Some(v), &format!("{w}.bidirectional")))
                .transpose()?;
            Ok::<_, String>(AuthoredArrowSpec {
                id,
                from_mark_id,
                to_mark_id,
                caption,
                evidence,
                file: site.file,
                line: site.line,
                end_line: site.end_line,
                callee,
                bidirectional,
                origin,
                certainty,
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    let label = optional(o, "label", where_)?;
    let narrative = optional(o, "narrative", where_)?;
    let witness_links = parse_anchors(o.get("witnessLinks"), &format!("{where_}.witnessLinks"))?;
    let anchors = parse_anchors(o.get("anchors"), &format!("{where_}.anchors"))?;
    Ok(AuthoredFlowLaneSpec {
        label,
        narrative,
        witness_links,
        anchors,
        boxes,
        arrows,
    })
}

pub fn parse_authored_flows(
    raw: &[u8],
    source_path: Option<&str>,
) -> Result<AuthoredFlowsDocument, String> {
    let bytes = raw.len() as u64;
    if bytes > FLOWS_MAX_INPUT_BYTES {
        return Err(format!("Flows file exceeds 1 MiB limit ({bytes} bytes)"));
    }
    let parsed = yaml::parse(&String::from_utf8_lossy(raw))?.map_or(Value::Null, to_value);
    let root = as_object(Some(&parsed), "flows file")?;
    let schema_version = positive_integer(root, "schemaVersion", "flows")?;
    if let Some(version) = schema_version
        && version != 1.0
    {
        return Err(format!(
            "Unsupported flows schemaVersion: {}",
            number_to_string(version)
        ));
    }
    let flows = root
        .get("flows")
        .and_then(Value::as_array)
        .ok_or("flows.flows must be an array")?
        .iter()
        .enumerate()
        .map(|(i, f)| {
            let w = format!("flows[{i}]");
            let o = as_object(Some(f), &w)?;
            let question = optional(o, "question", &w)?;
            let concern = optional(o, "concern", &w)?;
            Ok::<_, String>(AuthoredFlowSpec {
                id: required(o, "id", &w)?,
                title: required(o, "title", &w)?,
                question,
                concern,
                before: parse_lane(o.get("before"), &format!("{w}.before"))?,
                after: parse_lane(o.get("after"), &format!("{w}.after"))?,
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    let title = optional(root, "title", "flows")?;
    let summary = optional(root, "summary", "flows")?;
    Ok(AuthoredFlowsDocument {
        schema_version: schema_version.map(|_| 1),
        source_path: source_path.filter(|p| !p.is_empty()).map(str::to_string),
        base_revision: required(root, "baseRevision", "flows")?,
        head_revision: required(root, "headRevision", "flows")?,
        fingerprint: required(root, "fingerprint", "flows")?,
        title,
        summary,
        flows,
    })
}

#[cfg(test)]
mod tests {
    //! `flows_cases.json` holds hand-written texts and what `parseAuthoredFlows` of
    //! `dist/connectors/flows.js` returned or threw for each, with the path `r.flows.yaml`.
    use super::*;
    use serde_json::json;

    #[test]
    fn documents_and_refusals_match_typescript() {
        let cases: Value = serde_json::from_str(include_str!("flows_cases.json")).unwrap();
        for case in cases.as_array().unwrap() {
            let text = case[0].as_str().unwrap();
            let found = match parse_authored_flows(text.as_bytes(), Some("r.flows.yaml")) {
                Ok(document) => json!({ "ok": document }),
                Err(error) => json!({ "error": error }),
            };
            assert_eq!(found, case[1], "{text}");
        }
        let oversized = vec![b' '; 1024 * 1024 + 1];
        assert_eq!(
            parse_authored_flows(&oversized, None),
            Err("Flows file exceeds 1 MiB limit (1048577 bytes)".to_string())
        );
    }
}
