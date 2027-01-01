//! Caller-supplied JSON data tables keyed by file, symbol, or captured commit.

use std::collections::{HashMap, HashSet};

use archlens_engine::graph::limits::listed_files;
use archlens_types::graph::ProviderOutput;
use archlens_types::graph::attach::{Family, JoinKey};
use archlens_types::{EngineEntity, EngineLocation};
use serde_json::{Map, Value};

use super::{Capture, Needs, Source, file_location, gap};
use crate::commit_entity_id;

/// Join target kind for a caller-supplied data table.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TableKey {
    File,
    Symbol,
    Commit,
}

/// One row of a caller-supplied data table with scalar JSON values.
#[derive(Clone, Debug, PartialEq)]
pub struct TableRow {
    pub key: String,
    pub values: Map<String, Value>,
}

/// One caller-supplied data table.
#[derive(Clone, Debug, PartialEq)]
pub struct DataTable {
    pub name: String,
    pub key: TableKey,
    pub revision: String,
    pub date: String,
    pub origin: String,
    pub rows: Vec<TableRow>,
}

const RESERVED: [&str; 5] = ["joinKey", "origin", "date", "revision", "key"];
const BY_FILE: Family = Family {
    kind: "table-by-file",
    provider: "data-table",
    key: JoinKey::File,
    link_roles: &[],
};
const BY_SYMBOL: Family = Family {
    kind: "table-by-symbol",
    provider: "data-table",
    key: JoinKey::EntityId,
    link_roles: &[],
};
const BY_COMMIT: Family = Family {
    kind: "table-by-commit",
    provider: "data-table",
    key: JoinKey::EntityId,
    link_roles: &[],
};

pub(super) const NEEDS: Needs = Needs {
    history: false,
    changes: false,
    measurements: false,
    code: false,
    on_request: true,
};
pub(super) const SOURCE: Source = Source {
    families: &[BY_FILE, BY_SYMBOL, BY_COMMIT],
    collect,
};

fn table_gap(out: &mut ProviderOutput, family: &Family, detail: String) {
    gap(out, std::slice::from_ref(family), None, None, detail);
}

fn family_for(key: TableKey) -> &'static Family {
    match key {
        TableKey::File => &BY_FILE,
        TableKey::Symbol => &BY_SYMBOL,
        TableKey::Commit => &BY_COMMIT,
    }
}

struct JoinIndex<'a> {
    capture: &'a Capture<'a>,
    files: Option<HashSet<&'a str>>,
    symbols: Option<HashMap<&'a str, Option<&'a EngineEntity>>>,
    commits: Option<Option<HashMap<&'a str, usize>>>,
}

impl<'a> JoinIndex<'a> {
    fn new(capture: &'a Capture<'a>) -> Self {
        Self {
            capture,
            files: None,
            symbols: None,
            commits: None,
        }
    }

    fn commits(&mut self) -> Option<&HashMap<&'a str, usize>> {
        self.commits
            .get_or_insert_with(|| {
                self.capture
                    .inputs
                    .extra
                    .and_then(|x| x.activity)
                    .map(|cs| {
                        let mut counts = HashMap::new();
                        for c in cs {
                            if c.is_lineage_only() {
                                continue;
                            }
                            *counts.entry(c.id.as_str()).or_default() += 1;
                        }
                        counts
                    })
            })
            .as_ref()
    }

    fn resolve(
        &mut self,
        table: &DataTable,
        key: &str,
    ) -> (Option<String>, EngineLocation, Option<String>) {
        let name = &table.name;
        match table.key {
            TableKey::File => {
                let files = self
                    .files
                    .get_or_insert_with(|| listed_files(self.capture.head).into_iter().collect());
                if files.contains(key) {
                    (Some(key.into()), file_location(Some(key)), None)
                } else {
                    (
                        None,
                        file_location(None),
                        Some(format!("Table {name:?} key {key:?} is not a listed file.")),
                    )
                }
            }
            TableKey::Symbol => {
                let symbols = self.symbols.get_or_insert_with(|| {
                    let mut map: HashMap<&'a str, Option<&'a EngineEntity>> = HashMap::new();
                    for e in self.capture.code.iter().flat_map(|p| &p.entities) {
                        if e.kind == "declaration" {
                            map.entry(e.id.as_str())
                                .and_modify(|s| *s = None)
                                .or_insert(Some(e));
                        }
                    }
                    map
                });
                match symbols.get(key).copied() {
                    Some(Some(e)) => (Some(e.id.clone()), e.location.clone(), None),
                    Some(None) => (
                        None,
                        file_location(None),
                        Some(format!("Table {name:?} symbol key {key:?} is ambiguous.")),
                    ),
                    None => (
                        None,
                        file_location(None),
                        Some(format!(
                            "Table {name:?} key {key:?} is not a captured declaration."
                        )),
                    ),
                }
            }
            TableKey::Commit => match self.commits() {
                None => (None, file_location(None), None),
                Some(cs) => match cs.get(key).copied() {
                    Some(1) => (Some(commit_entity_id(key)), file_location(None), None),
                    Some(_) => (
                        None,
                        file_location(None),
                        Some(format!("Table {name:?} commit key {key:?} is ambiguous.")),
                    ),
                    None => (
                        None,
                        file_location(None),
                        Some(format!(
                            "Table {name:?} key {key:?} is not a captured commit SHA."
                        )),
                    ),
                },
            },
        }
    }
}

fn row_attrs(
    table: &DataTable,
    row: &TableRow,
    family: &Family,
    out: &mut ProviderOutput,
) -> Option<Map<String, Value>> {
    let bad: Vec<&str> = row
        .values
        .iter()
        .filter_map(|(k, v)| {
            (RESERVED.contains(&k.as_str()) || v.is_object() || v.is_array()).then_some(k.as_str())
        })
        .collect();
    if !bad.is_empty() {
        let msg = format!(
            "Table {:?} row {:?} has reserved or non-scalar field(s) {}; row skipped.",
            table.name,
            row.key,
            bad.join(", ")
        );
        table_gap(out, family, msg);
        return None;
    }
    let mut attrs = Map::with_capacity(row.values.len() + 5);
    for (k, v) in &row.values {
        attrs.insert(k.clone(), v.clone());
    }
    for (k, v) in [
        ("origin", &table.origin),
        ("date", &table.date),
        ("revision", &table.revision),
        ("key", &row.key),
    ] {
        attrs.insert(k.into(), Value::String(v.clone()));
    }
    Some(attrs)
}

fn collect_table(
    ti: usize,
    table: &DataTable,
    family: &'static Family,
    idx: &mut JoinIndex<'_>,
    out: &mut ProviderOutput,
) {
    if table.key == TableKey::Commit && idx.commits().is_none() {
        table_gap(
            out,
            family,
            format!(
                "Table {:?} has no captured commit series to verify keys.",
                table.name
            ),
        );
    }
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for r in &table.rows {
        if !r.key.trim().is_empty() {
            *counts.entry(r.key.as_str()).or_default() += 1;
        }
    }
    let mut dupes = HashSet::new();
    for (ri, row) in table.rows.iter().enumerate() {
        if row.key.trim().is_empty() {
            table_gap(
                out,
                family,
                format!(
                    "Table {:?} has a row with a blank key; row skipped.",
                    table.name
                ),
            );
            continue;
        }
        let n = counts[row.key.as_str()];
        if n > 1 {
            if dupes.insert(row.key.as_str()) {
                table_gap(
                    out,
                    family,
                    format!(
                        "Table {:?} has {n} duplicate rows for key {:?}; none emitted.",
                        table.name, row.key
                    ),
                );
            }
            continue;
        }
        let Some(mut attrs) = row_attrs(table, row, family, out) else {
            continue;
        };
        let (join_key, location, problem) = idx.resolve(table, &row.key);
        if let Some(detail) = problem {
            table_gap(out, family, detail);
        }
        if let Some(jk) = join_key {
            attrs.insert("joinKey".into(), Value::String(jk));
        }
        out.entities.push(EngineEntity {
            id: format!("{}:{}:{ti}:{ri}", family.provider, family.kind),
            provider: family.provider.into(),
            kind: "extension".into(),
            subkind: Some(family.kind.into()),
            name: Some(table.name.clone()),
            qualified_name: None,
            exported: None,
            location,
            certainty: "measured".into(),
            text: None,
            attrs: Some(Value::Object(attrs)),
        });
    }
}

fn collect(capture: &Capture<'_>) -> Result<Option<ProviderOutput>, String> {
    let Some(tables) = capture
        .inputs
        .extra
        .and_then(|x| x.tables)
        .filter(|t| !t.is_empty())
    else {
        return Ok(None);
    };
    let mut out = ProviderOutput {
        provider: BY_FILE.provider.into(),
        ..ProviderOutput::default()
    };
    let head_rev = capture.head.revision.as_deref();
    let mut names: HashMap<(&'static str, &str), usize> = HashMap::new();
    let mut valid = Vec::new();
    for (ti, table) in tables.iter().enumerate() {
        let family = family_for(table.key);
        *names.entry((family.kind, table.name.as_str())).or_default() += 1;
        if [&table.name, &table.revision, &table.date, &table.origin]
            .into_iter()
            .any(|s| s.trim().is_empty())
        {
            table_gap(
                &mut out,
                family,
                format!(
                    "Table {:?} ({}) has blank metadata; no rows emitted.",
                    table.name, family.kind
                ),
            );
            continue;
        }
        if head_rev != Some(table.revision.as_str()) {
            let expected = head_rev.unwrap_or("missing");
            table_gap(
                &mut out,
                family,
                format!(
                    "Table {:?} revision {:?} mismatches head {expected:?}; no rows emitted.",
                    table.name, table.revision
                ),
            );
            continue;
        }
        valid.push((ti, table, family));
    }
    let mut dupes = HashSet::new();
    let mut idx = JoinIndex::new(capture);
    for (ti, table, family) in valid {
        let key = (family.kind, table.name.as_str());
        let n = names[&key];
        if n > 1 {
            if dupes.insert(key) {
                table_gap(
                    &mut out,
                    family,
                    format!(
                        "Table {:?} ({}) is defined {n} times; no rows emitted.",
                        table.name, family.kind
                    ),
                );
            }
            continue;
        }
        out.collected.insert(family.kind.into());
        collect_table(ti, table, family, &mut idx, &mut out);
    }
    Ok(Some(out))
}

#[cfg(test)]
mod tests;
