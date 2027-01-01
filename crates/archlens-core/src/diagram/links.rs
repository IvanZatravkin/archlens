//! Mirrors `src/diagram/links.ts`. Links files are authored claims in the analysed repository:
//! anything malformed is reported, never refused with an error.

use std::sync::LazyLock;

use indexmap::IndexMap;
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::js::{js_trim, utf16_len};
use crate::yaml::{Node, Value, parse_document};

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinksSource {
    pub path: String,
    pub text: String,
    /// `capture`, or `local` for a reviewer-supplied file outside the capture.
    pub origin: String,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoxClaim {
    pub id: String,
    pub files: Vec<String>,
    pub symbols: Vec<String>,
    pub packages: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArrowClaim {
    pub from: String,
    pub to: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub purpose: Option<String>,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinksFile {
    pub scope: Vec<String>,
    pub boxes: Vec<BoxClaim>,
    pub arrows: Vec<ArrowClaim>,
    pub problems: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diagram: Option<String>,
    /// 1-based index among the document's Mermaid blocks.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub block: Option<u32>,
}

const KINDS: [&str; 5] = ["uses", "types", "extends", "creates", "message"];
const KEYS: [&str; 5] = ["diagram", "block", "moduleScope", "boxes", "arrows"];
const PREMISE_KEYS: [&str; 3] = ["foldHelpers", "helperFolds", "workerCopies"];
const BOX_KEYS: [&str; 4] = ["files", "symbols", "packages", "note"];

type Mapping = IndexMap<String, Node>;

fn mapping(node: Option<&Node>) -> Option<&Mapping> {
    match node.map(|n| &n.value) {
        Some(Value::Map(map)) => Some(map),
        _ => None,
    }
}

fn text(node: Option<&Node>) -> Option<&str> {
    match node.map(|n| &n.value) {
        Some(Value::Str(s)) => Some(s),
        _ => None,
    }
}

fn filled(node: Option<&Node>) -> Option<&str> {
    text(node).filter(|s| !js_trim(s).is_empty())
}

fn strings(node: Option<&Node>, where_: &str, problems: &mut Vec<String>) -> Vec<String> {
    let list: Option<Vec<&Node>> = match node {
        None => Some(Vec::new()),
        Some(node) => match &node.value {
            Value::Null => Some(Vec::new()),
            Value::Str(_) => Some(vec![node]),
            Value::List(items) => Some(items.iter().collect()),
            _ => None,
        },
    };
    let list = list.and_then(|items| {
        items
            .into_iter()
            .map(|item| {
                filled(Some(item))
                    .filter(|s| utf16_len(s) <= 500)
                    .map(str::to_string)
            })
            .collect::<Option<Vec<_>>>()
    });
    list.unwrap_or_else(|| {
        problems.push(format!(
            "{where_} must be a string or a list of nonempty strings (at most 500 characters)"
        ));
        Vec::new()
    })
}

/// The two box ids of an `"A -> B"` key.
fn arrow_ends(key: &str) -> Option<(&str, &str)> {
    // `\s` is spelled out because the regex crate's differs from JavaScript's.
    static ARROW: LazyLock<Regex> = LazyLock::new(|| {
        let space = r"[\t-\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]*";
        let id = "([A-Za-z0-9_./]+)";
        Regex::new(&format!("^{space}{id}{space}-{{1,2}}>{space}{id}{space}$"))
            .expect("static regex")
    });
    let found = ARROW.captures(key)?;
    Some((found.get(1)?.as_str(), found.get(2)?.as_str()))
}

// @topic mermaid-diagram-checking
pub fn read_links(source: &str) -> LinksFile {
    let mut links = LinksFile {
        diagram: None,
        block: None,
        scope: Vec::new(),
        boxes: Vec::new(),
        arrows: Vec::new(),
        problems: Vec::new(),
    };
    let document = parse_document(source);
    if let Some(error) = document.errors.first() {
        let first = error.split('\n').next().unwrap_or_default();
        links.problems.push(format!("Not valid YAML: {first}"));
        return links;
    }
    let data = match document.into_js() {
        Ok(data) => data,
        Err(error) => {
            links.problems.push(format!("Not read: {error}"));
            return links;
        }
    };
    let Some(data) = mapping(data.as_ref()) else {
        links
            .problems
            .push("A links file must be a YAML mapping".to_string());
        return links;
    };
    let problems = &mut links.problems;
    for key in data.keys() {
        if PREMISE_KEYS.contains(&key.as_str()) {
            problems.push(format!(
                "{key} ignored: premises are read only from the reviewer's trusted configuration"
            ));
        } else if !KEYS.contains(&key.as_str()) {
            problems.push(format!("Unknown key {key} ignored"));
        }
    }
    match filled(data.get("diagram")) {
        Some(diagram) => links.diagram = Some(diagram.to_string()),
        None => problems
            .push("diagram must name the Markdown document holding the Mermaid block".to_string()),
    }
    if let Some(block) = data.get("block") {
        match block.value {
            Value::Num(n) if n.fract() == 0.0 && n > 0.0 && n <= 9_007_199_254_740_991.0 => {
                // No document has this many blocks, so the clamp changes no lookup.
                links.block = Some(n.min(f64::from(u32::MAX)) as u32);
            }
            _ => problems.push("block must be a positive integer".to_string()),
        }
    }
    links.scope = strings(data.get("moduleScope"), "moduleScope", problems);

    let boxes = mapping(data.get("boxes"));
    if data.contains_key("boxes") && boxes.is_none() {
        problems.push("boxes must be a mapping from diagram box id".to_string());
    }
    for (id, raw) in boxes.into_iter().flatten() {
        let mut claim = BoxClaim {
            id: id.clone(),
            files: Vec::new(),
            symbols: Vec::new(),
            packages: Vec::new(),
            note: None,
        };
        if let Some(fields) = mapping(Some(raw)) {
            for key in fields.keys() {
                if !BOX_KEYS.contains(&key.as_str()) {
                    problems.push(format!("Unknown key boxes.{id}.{key} ignored"));
                }
            }
            let mut list =
                |key: &str| strings(fields.get(key), &format!("boxes.{id}.{key}"), problems);
            claim.files = list("files");
            claim.symbols = list("symbols");
            claim.packages = list("packages");
            if let Some(note) = fields.get("note") {
                match &note.value {
                    Value::Str(note) => claim.note = Some(note.clone()),
                    _ => problems.push(format!("boxes.{id}.note must be text")),
                }
            }
        } else if raw.value != Value::Null {
            problems.push(format!("boxes.{id} must be a mapping"));
        }
        links.boxes.push(claim);
    }

    let arrows = mapping(data.get("arrows"));
    if data.contains_key("arrows") && arrows.is_none() {
        problems.push(r#"arrows must be a mapping like "A -> B": uses"#.to_string());
    }
    for (key, raw) in arrows.into_iter().flatten() {
        // A value that is no mapping is shorthand for `{ kind: value }`.
        let claim = mapping(Some(raw));
        let stated = match claim {
            Some(claim) => claim.get("kind"),
            None => Some(raw),
        };
        let authored_purpose = claim.and_then(|c| c.get("purpose"));
        let purpose = filled(authored_purpose);
        let kind = match stated {
            None if purpose.is_some() => Some("purpose"),
            _ => KINDS.into_iter().find(|k| text(stated) == Some(*k)),
        };
        let extra = claim.is_some_and(|c| c.keys().any(|k| k != "kind" && k != "purpose"));
        let (Some((from, to)), Some(kind), false) = (arrow_ends(key), kind, extra) else {
            problems.push(format!(
                r#"arrows.{key} ignored: write "A -> B": {}, or "A -> B": {{ purpose: text }}, optionally with kind"#,
                KINDS.join("|")
            ));
            continue;
        };
        if authored_purpose.is_some() && purpose.is_none() {
            problems.push(format!("arrows.{key}.purpose must be nonempty text"));
        }
        links.arrows.push(ArrowClaim {
            from: from.to_string(),
            to: to.to_string(),
            kind: kind.to_string(),
            purpose: purpose.map(str::to_string),
        });
    }
    links
}

#[cfg(test)]
mod tests {
    //! Expected values are what `dist` of `src/diagram/links.ts` gives for the same text.
    use super::*;
    use serde_json::json;

    const SOURCE: &str = r#"diagram: docs/a.md
block: 0
moduleScope: src/**
foldHelpers: true
extra: 1
boxes:
  A: ~
  B: { files: [a.ts, " "], note: 3, colour: red }
  C: 5
arrows:
  "A -> B": uses
  "\u00a0A-->C ": { purpose: why }
  "A => B": uses
  "B -> A": purpose
  "C -> A": { kind: types, purpose: "" }
"#;

    #[test]
    fn claims_are_read_and_malformed_ones_reported() {
        let ignored = |key: &str| {
            format!(
                r#"arrows.{key} ignored: write "A -> B": uses|types|extends|creates|message, or "A -> B": {{ purpose: text }}, optionally with kind"#
            )
        };
        let empty = |id: &str| json!({"id": id, "files": [], "symbols": [], "packages": []});
        assert_eq!(
            serde_json::to_value(read_links(SOURCE)).unwrap(),
            json!({
                "diagram": "docs/a.md",
                "scope": ["src/**"],
                "boxes": [empty("A"), empty("B"), empty("C")],
                "arrows": [
                    {"from": "A", "to": "B", "kind": "uses"},
                    {"from": "A", "to": "C", "kind": "purpose", "purpose": "why"},
                    {"from": "C", "to": "A", "kind": "types"},
                ],
                "problems": [
                    "foldHelpers ignored: premises are read only from the reviewer's trusted configuration",
                    "Unknown key extra ignored",
                    "block must be a positive integer",
                    "Unknown key boxes.B.colour ignored",
                    "boxes.B.files must be a string or a list of nonempty strings (at most 500 characters)",
                    "boxes.B.note must be text",
                    "boxes.C must be a mapping",
                    ignored("A => B"),
                    ignored("B -> A"),
                    "arrows.C -> A.purpose must be nonempty text",
                ],
            })
        );
        assert_eq!(
            read_links("a: &x 1\nb: *x\n").problems,
            ["Not read: Alias resolution is disabled"]
        );
    }
}
