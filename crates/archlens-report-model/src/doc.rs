//! The authored `*.report.yaml` as an ordered raw tree (`parseReportFile`, `src/report/file.ts`).
//!
//! The checks report malformed shapes themselves, so nothing is typed here: [`RawMap::get`]
//! returning `Some` with a failing `as_*` is "present with the wrong type", `None` is "absent".

use archlens_core::yaml;
use indexmap::IndexMap;
use serde::ser::{Serialize, SerializeMap, SerializeSeq, Serializer};

pub const REPORT_MAX_INPUT_BYTES: usize = 1024 * 1024;

/// Identity of an authored list or map. Cloning keeps it, so a copied document, picture or arrow
/// is found under the same key as its source in maps that TypeScript keys by object identity.
pub type NodeId = u32;

// @topic yaml-parsing
#[derive(Clone, Debug, PartialEq)]
pub enum Raw {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    List(RawList),
    Map(RawMap),
}

// @topic yaml-parsing
#[derive(Clone, Debug, PartialEq)]
pub struct RawList {
    pub id: NodeId,
    pub items: Vec<Raw>,
}

// @topic yaml-parsing
/// A mapping in JavaScript property order.
#[derive(Clone, Debug, PartialEq)]
pub struct RawMap {
    pub id: NodeId,
    entries: IndexMap<String, Raw>,
}

// @topic yaml-parsing
#[derive(Clone, Debug, PartialEq)]
pub struct ReportDocument {
    pub root: RawMap,
}

// @topic yaml-parsing
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct ReportFileError(pub String);

impl Raw {
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Raw::Str(value) => Some(value),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Raw::Bool(value) => Some(*value),
            _ => None,
        }
    }

    pub fn as_num(&self) -> Option<f64> {
        match self {
            Raw::Num(value) => Some(*value),
            _ => None,
        }
    }

    pub fn as_list(&self) -> Option<&RawList> {
        match self {
            Raw::List(value) => Some(value),
            _ => None,
        }
    }

    pub fn as_map(&self) -> Option<&RawMap> {
        match self {
            Raw::Map(value) => Some(value),
            _ => None,
        }
    }

    /// JavaScript truthiness.
    pub fn truthy(&self) -> bool {
        match self {
            Raw::Null => false,
            Raw::Bool(value) => *value,
            Raw::Num(value) => *value != 0.0 && !value.is_nan(),
            Raw::Str(value) => !value.is_empty(),
            Raw::List(_) | Raw::Map(_) => true,
        }
    }
}

impl RawMap {
    pub fn get(&self, key: &str) -> Option<&Raw> {
        self.entries.get(key)
    }

    /// `entries` are in JavaScript property order, as the parser builds them.
    pub fn new(id: NodeId, entries: impl IntoIterator<Item = (String, Raw)>) -> RawMap {
        RawMap {
            id,
            entries: entries.into_iter().collect(),
        }
    }

    /// Removes a property; the others keep their order.
    pub fn remove(&mut self, key: &str) {
        self.entries.shift_remove(key);
    }

    pub fn contains_key(&self, key: &str) -> bool {
        self.entries.contains_key(key)
    }

    /// Assigns a named property: an existing one keeps its position, a new one is appended.
    pub fn insert(&mut self, key: impl Into<String>, value: Raw) {
        self.entries.insert(key.into(), value);
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &Raw)> {
        self.entries
            .iter()
            .map(|(key, value)| (key.as_str(), value))
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

impl Serialize for Raw {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Raw::Null => serializer.serialize_unit(),
            Raw::Bool(value) => serializer.serialize_bool(*value),
            // Whole numbers as integers, so they equal the `serde_json` integers in queries.
            Raw::Num(value)
                if value.fract() == 0.0 && (i64::MIN as f64..i64::MAX as f64).contains(value) =>
            {
                serializer.serialize_i64(*value as i64)
            }
            Raw::Num(value) => serializer.serialize_f64(*value),
            Raw::Str(value) => serializer.serialize_str(value),
            Raw::List(list) => {
                let mut seq = serializer.serialize_seq(Some(list.items.len()))?;
                for item in &list.items {
                    seq.serialize_element(item)?;
                }
                seq.end()
            }
            Raw::Map(map) => map.serialize(serializer),
        }
    }
}

impl Serialize for RawMap {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut out = serializer.serialize_map(Some(self.len()))?;
        for (key, value) in self.iter() {
            out.serialize_entry(key, value)?;
        }
        out.end()
    }
}

// @topic yaml-parsing
pub fn parse_report_file(text: &str) -> Result<ReportDocument, ReportFileError> {
    let bytes = text.len();
    if bytes > REPORT_MAX_INPUT_BYTES {
        return Err(ReportFileError(format!(
            "Report file exceeds 1 MiB limit ({bytes} bytes)"
        )));
    }
    let root = yaml::parse(text).map_err(ReportFileError)?;
    match root.map(|node| raw(node, &mut 0)) {
        Some(Raw::Map(root)) => Ok(ReportDocument { root }),
        _ => Err(ReportFileError("report file must be a YAML mapping".into())),
    }
}

/// Numbers lists and maps in document order.
fn raw(node: yaml::Node, next_id: &mut NodeId) -> Raw {
    let mut id = || {
        *next_id += 1;
        *next_id - 1
    };
    match node.value {
        yaml::Value::Null => Raw::Null,
        yaml::Value::Bool(value) => Raw::Bool(value),
        yaml::Value::Num(value) => Raw::Num(value),
        yaml::Value::Str(value) => Raw::Str(value),
        yaml::Value::List(items) => {
            let id = id();
            Raw::List(RawList {
                id,
                items: items.into_iter().map(|item| raw(item, next_id)).collect(),
            })
        }
        yaml::Value::Map(entries) => {
            let id = id();
            Raw::Map(RawMap {
                id,
                entries: entries
                    .into_iter()
                    .map(|(key, value)| (key, raw(value, next_id)))
                    .collect(),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn size_cap_and_root_shape_have_exact_wording() {
        let error = |text: &str| parse_report_file(text).expect_err("refused").0;
        assert_eq!(
            error(&"#".repeat(REPORT_MAX_INPUT_BYTES + 1)),
            "Report file exceeds 1 MiB limit (1048577 bytes)"
        );
        for text in ["", "# x\n", "hello\n", "- 1\n"] {
            assert_eq!(error(text), "report file must be a YAML mapping");
        }
    }

    #[test]
    fn every_list_and_map_has_its_own_id_that_a_copy_keeps() {
        let document = parse_report_file("a: [{}, []]\n").expect("parses");
        let list = document.root.get("a").and_then(Raw::as_list).expect("list");
        let ids = [
            document.root.id,
            list.id,
            list.items[0].as_map().expect("map").id,
            list.items[1].as_list().expect("list").id,
        ];
        assert_eq!(ids, [0, 1, 2, 3]);
        assert_eq!(document.clone(), document);
    }

    #[test]
    fn whole_numbers_serialize_as_integers() {
        let document = parse_report_file("a: [2, 2.5]\n").expect("parses");
        assert_eq!(
            serde_json::to_value(&document.root).expect("serializes"),
            serde_json::json!({"a": [2, 2.5]})
        );
    }
}
