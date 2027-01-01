//! The record families of `archlens-review-tree/1` and the composition of records back into a
//! review, as `src/review/tree.ts` does it; `tree_partition` takes a review apart.

use std::collections::HashMap;
use std::collections::hash_map::Entry;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

use crate::model::ReviewViewsData;

mod families;
#[cfg(test)]
mod tests;

pub use families::{FAMILIES, FamilySpec, container_rank};
use families::{Rows, at_mut, family_by_name, family_of, rows_of};

pub const REVIEW_TREE_FORMAT: &str = "archlens-review-tree/1";

// @topic review-tree-partitioning
#[derive(Debug, Error)]
pub enum TreeError {
    #[error("{0}")]
    Invalid(String),
}

// @topic review-tree-partitioning
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct StoredRecord {
    pub f: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub s: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub k: Option<String>,
    pub i: usize,
    pub v: Value,
}

// @topic path-safety-normalization
/// The folder storing an item of this repository path; `""` for root or unsafe paths.
pub fn folder_of(file: Option<&str>) -> String {
    let Some(f) = file else {
        return String::new();
    };
    let folder = match f.rfind('/') {
        Some(idx) => &f[..idx],
        None => "",
    };
    if folder.is_empty() {
        return String::new();
    }
    if folder
        .split('/')
        .all(|s| !s.is_empty() && s != "." && s != "..")
    {
        folder.to_string()
    } else {
        String::new()
    }
}

// @topic review-tree-partitioning
/// Composes the typed report record by record, without holding the whole report as JSON.
///
/// It answers only for a report that [`ReviewComposer`] and the model accept; for any other it
/// gives `None`, and the caller takes that path for its message.
#[derive(Default)]
pub struct TypedComposer {
    families: HashMap<(&'static str, bool), Box<dyn Rows>>,
}

impl TypedComposer {
    pub fn add(&mut self, record: StoredRecord) -> bool {
        let Some(family) = family_of(&record) else {
            return false;
        };
        let head = record.s.as_deref() == Some("head");
        let rows = match self.families.entry((family.f, head)) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => match rows_of(family.f, head) {
                Some(rows) => entry.insert(rows),
                None => return false,
            },
        };
        rows.add(record.i, record.k, record.v)
    }

    pub fn finish(self, mut repository: Value) -> Option<ReviewViewsData> {
        if !repository.is_object() {
            return None;
        }
        // Records only fill a container the repository holds, of the family's own shape.
        for &(name, head) in self.families.keys() {
            let family = family_by_name(name)?;
            let side = if head { "head" } else { "base" };
            let path: Vec<&str> = family
                .path
                .iter()
                .map(|&seg| if seg == "$" { side } else { seg })
                .collect();
            let held = at_mut(&mut repository, &path)?;
            if !(if family.keyed {
                held.is_object()
            } else {
                held.is_array()
            }) {
                return None;
            }
        }
        let mut data = ReviewViewsData::deserialize(repository).ok()?;
        for rows in self.families.into_values() {
            if !rows.place(&mut data) {
                return None;
            }
        }
        Some(data)
    }
}

// @topic review-tree-partitioning
pub struct ReviewComposer {
    repository: Value,
    buckets: HashMap<(String, Option<String>), Vec<StoredRecord>>,
}

impl ReviewComposer {
    pub fn new(repository: Value) -> Self {
        Self {
            repository,
            buckets: HashMap::new(),
        }
    }

    /// The report data the records added so far go into.
    pub fn holding(mut self, repository: Value) -> Self {
        self.repository = repository;
        self
    }

    pub fn add(&mut self, record: StoredRecord) -> Result<(), TreeError> {
        if family_of(&record).is_none() {
            return Err(TreeError::Invalid(format!(
                "Unknown review record {}/{:?} #{}",
                record.f, record.s, record.i
            )));
        }
        self.buckets
            .entry((record.f.clone(), record.s.clone()))
            .or_default()
            .push(record);
        Ok(())
    }

    pub fn finish_value(mut self) -> Result<Value, TreeError> {
        for ((f, s), mut records) in self.buckets {
            let fam = family_by_name(&f)
                .ok_or_else(|| TreeError::Invalid(format!("Unknown family {f}")))?;
            let resolved_path: Vec<&str> = fam
                .path
                .iter()
                .map(|&seg| {
                    if seg == "$" {
                        s.as_deref().unwrap_or("$")
                    } else {
                        seg
                    }
                })
                .collect();
            let target = at_mut(&mut self.repository, &resolved_path).ok_or_else(|| {
                TreeError::Invalid(format!(
                    "Review records for {}, which the report does not hold",
                    resolved_path.join(".")
                ))
            })?;
            records.sort_by_key(|r| r.i);
            for (idx, r) in records.into_iter().enumerate() {
                if r.i != idx {
                    return Err(TreeError::Invalid(format!(
                        "Review {} item {idx} is missing or stored twice",
                        resolved_path.join(".")
                    )));
                }
                match target {
                    Value::Array(arr) => arr.push(r.v),
                    Value::Object(map) => {
                        map.insert(r.k.unwrap_or_default(), r.v);
                    }
                    _ => {
                        return Err(TreeError::Invalid(format!(
                            "Invalid container for {}",
                            resolved_path.join(".")
                        )));
                    }
                }
            }
        }
        Ok(self.repository)
    }

    pub fn finish(self) -> Result<ReviewViewsData, TreeError> {
        let val = self.finish_value()?;
        serde_json::from_value(val).map_err(|e| TreeError::Invalid(e.to_string()))
    }
}
