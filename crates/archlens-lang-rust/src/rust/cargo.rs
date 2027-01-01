use regex::Regex;
use rustc_hash::FxHashMap;
use toml::de::{DeTable, DeValue};

use crate::rust::types::OrderedMap;
use archlens_engine::posix_path::{dirname, normalize_segments};
use archlens_engine::source_glob;
use archlens_types::rust::RustTreeLimit;

#[derive(Clone, Debug)]
pub(crate) enum TomlVal {
    Table(OrderedMap<String, TomlVal>),
    Array(Vec<TomlVal>),
    Str(String),
    Int(i64),
    Float(f64),
    Bool(bool),
    Other,
}

impl TomlVal {
    pub(crate) fn as_table(&self) -> Option<&OrderedMap<String, TomlVal>> {
        match self {
            TomlVal::Table(m) => Some(m),
            _ => None,
        }
    }

    pub(crate) fn as_str(&self) -> Option<&str> {
        match self {
            TomlVal::Str(s) => Some(s),
            _ => None,
        }
    }

    pub(crate) fn as_array(&self) -> Option<&[TomlVal]> {
        match self {
            TomlVal::Array(a) => Some(a),
            _ => None,
        }
    }

    pub(crate) fn as_bool(&self) -> Option<bool> {
        match self {
            TomlVal::Bool(b) => Some(*b),
            _ => None,
        }
    }

    pub(crate) fn to_js_string(&self) -> String {
        match self {
            TomlVal::Str(s) => s.clone(),
            TomlVal::Int(n) => n.to_string(),
            TomlVal::Float(f) => f.to_string(),
            TomlVal::Bool(b) => b.to_string(),
            _ => "[object Object]".to_string(),
        }
    }
}

pub(crate) struct Manifest {
    pub(crate) file: String,
    pub(crate) doc: OrderedMap<String, TomlVal>,
    lines: FxHashMap<Vec<String>, u32>,
}

impl Manifest {
    pub(crate) fn line_of(&self, parts: &[&str]) -> Option<u32> {
        let key: Vec<String> = parts.iter().map(|s| (*s).to_string()).collect();
        self.lines.get(&key).copied()
    }

    pub(crate) fn line_of_owned(&self, parts: &[String]) -> Option<u32> {
        self.lines.get(parts).copied()
    }
}

pub(crate) fn is_manifest(file: &str) -> bool {
    file == "Cargo.toml" || file.ends_with("/Cargo.toml")
}

pub(crate) fn dir_of(file: &str) -> &str {
    if file.contains('/') {
        dirname(file)
    } else {
        ""
    }
}

pub(crate) fn posix_join(dir: &str, rel: &str) -> String {
    let raw = if dir.is_empty() {
        rel.to_string()
    } else {
        format!("{dir}/{rel}")
    };
    if raw.is_empty() {
        return String::new();
    }
    let abs = raw.starts_with('/');
    let joined = normalize_segments(&raw, !abs);
    let normalized = if abs {
        format!("/{joined}")
    } else if joined.is_empty() {
        ".".to_string()
    } else {
        joined
    };
    let trimmed = normalized.strip_suffix('/').unwrap_or(&normalized);
    if trimmed == "." {
        String::new()
    } else {
        trimmed.to_string()
    }
}

/// A member or exclude pattern arch-engine would throw on fails the whole collection.
pub(crate) fn member_glob(pattern: &str) -> Result<Regex, String> {
    source_glob(pattern).ok_or_else(|| format!("Invalid source glob: {pattern}"))
}

fn build_line_starts(text: &str) -> Vec<usize> {
    let mut starts = vec![0usize];
    for (i, b) in text.bytes().enumerate() {
        if b == b'\n' {
            starts.push(i + 1);
        }
    }
    starts
}

fn line_at(line_starts: &[usize], byte_offset: usize) -> u32 {
    line_starts.partition_point(|&s| s <= byte_offset) as u32
}

fn note_line(lines: &mut FxHashMap<Vec<String>, u32>, parts: &[String], line: u32) {
    for i in 1..=parts.len() {
        let key = parts[..i].to_vec();
        lines
            .entry(key)
            .and_modify(|cur| {
                if *cur > line {
                    *cur = line;
                }
            })
            .or_insert(line);
    }
}

fn de_value_to_toml(
    val: &DeValue<'_>,
    prefix: &[String],
    line_starts: &[usize],
    lines: &mut FxHashMap<Vec<String>, u32>,
) -> TomlVal {
    match val {
        DeValue::String(s) => TomlVal::Str(s.as_ref().to_string()),
        DeValue::Integer(n) => i64::from_str_radix(n.as_str(), n.radix())
            .map(TomlVal::Int)
            .unwrap_or_else(|_| TomlVal::Str(n.to_string())),
        DeValue::Float(f) => f
            .as_str()
            .parse::<f64>()
            .map(TomlVal::Float)
            .unwrap_or(TomlVal::Other),
        DeValue::Boolean(b) => TomlVal::Bool(*b),
        DeValue::Array(arr) => {
            let mut items = Vec::with_capacity(arr.len());
            for elem in arr.iter() {
                if matches!(elem.get_ref(), DeValue::Table(_)) {
                    note_line(lines, prefix, line_at(line_starts, elem.span().start));
                }
                items.push(de_value_to_toml(elem.get_ref(), prefix, line_starts, lines));
            }
            TomlVal::Array(items)
        }
        DeValue::Table(tbl) => TomlVal::Table(de_table_to_toml(tbl, prefix, line_starts, lines)),
        DeValue::Datetime(_) => TomlVal::Other,
    }
}

fn de_table_to_toml(
    tbl: &DeTable<'_>,
    prefix: &[String],
    line_starts: &[usize],
    lines: &mut FxHashMap<Vec<String>, u32>,
) -> OrderedMap<String, TomlVal> {
    let mut sorted_entries: Vec<_> = tbl.iter().collect();
    // `toml::DeTable` defaults to lexicographic BTreeMap order without `preserve_order`.
    // Sorting by key byte span restores source declaration order.
    sorted_entries.sort_by_key(|(k, _)| k.span().start);
    let mut map = OrderedMap::new();
    for (k, v) in sorted_entries {
        let key_name = k.get_ref().as_ref().to_string();
        let mut next = prefix.to_vec();
        next.push(key_name.clone());
        note_line(lines, &next, line_at(line_starts, k.span().start));
        if matches!(v.get_ref(), DeValue::Table(_)) {
            note_line(lines, &next, line_at(line_starts, v.span().start));
        }
        let converted = de_value_to_toml(v.get_ref(), &next, line_starts, lines);
        map.insert(key_name, converted);
    }
    map
}

pub(crate) fn parse_manifest(
    file: &str,
    text: &str,
    limits: &mut Vec<RustTreeLimit>,
) -> Option<Manifest> {
    match DeTable::parse(text) {
        Ok(doc) => {
            let line_starts = build_line_starts(text);
            let mut lines = FxHashMap::default();
            let table = de_table_to_toml(doc.get_ref(), &[], &line_starts, &mut lines);
            Some(Manifest {
                file: file.to_string(),
                doc: table,
                lines,
            })
        }
        Err(err) => {
            let line = err
                .span()
                .map(|s| line_at(&build_line_starts(text), s.start));
            limits.push(RustTreeLimit {
                kind: "manifest-unparsed".to_string(),
                file: file.to_string(),
                line,
                detail: err.message().to_string(),
            });
            None
        }
    }
}
