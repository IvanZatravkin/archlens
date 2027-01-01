//! The writing half of `src/review/stored.ts`: `<out>/report/` and `history.json`, one record at a
//! time, so the review is never held as JSON.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufWriter, ErrorKind, Write};
use std::path::Path;

use archlens_core::js::{
    js_cmp, node_fs_error_or_display, path_join, to_js_json_string, to_js_json_writer,
};
use archlens_core::{REVIEW_TREE_FORMAT, ReviewViewsData};
use archlens_engine::sha256_hex;
use archlens_review::tree_partition::{partition_records, with_repository};
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::review_store::{ReviewStoreError, html_chars};

// @topic review-tree-partitioning
/// The identity of a written review and the bound on its embedded JSON.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WrittenReview {
    pub digest: String,
    pub json_chars: usize,
}

#[derive(Serialize)]
struct Child {
    name: String,
    digest: String,
}

/// `folder.json`, serialized with its fields in this order.
#[derive(Serialize)]
struct Manifest<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    format: Option<&'a str>,
    path: &'a str,
    digest: &'a str,
    records: usize,
    children: &'a [Child],
    #[serde(skip_serializing_if = "Option::is_none")]
    repository: Option<&'a ReviewViewsData>,
    #[serde(skip_serializing_if = "Option::is_none")]
    history: Option<&'a str>,
}

struct Folder {
    path: String,
    records: usize,
    digest: String,
}

/// A failed file system call, worded as Node words it.
fn failure(error: &io::Error, syscall: &str, path: &str) -> ReviewStoreError {
    ReviewStoreError::Invalid(if error.kind() == ErrorKind::AlreadyExists {
        format!("EEXIST: file already exists, {syscall} '{path}'")
    } else {
        node_fs_error_or_display(error, syscall, path)
    })
}

/// Opens a file for writing; an existing one is refused unless `overwrite`.
pub(crate) fn open_for_writing(path: &str, overwrite: bool) -> Result<File, ReviewStoreError> {
    let mut options = OpenOptions::new();
    options.write(true);
    if overwrite {
        options.create(true).truncate(true);
    } else {
        options.create_new(true);
    }
    options.open(path).map_err(|e| failure(&e, "open", path))
}

fn parent_of(folder: &str) -> &str {
    folder.rfind('/').map_or("", |at| &folder[..at])
}

/// Makes the folders under `root` and writes each one's `items.ndjson`, parents before children.
fn write_items(
    root: &str,
    data: &ReviewViewsData,
    json_chars: &mut usize,
) -> Result<Vec<Folder>, ReviewStoreError> {
    let mut records = partition_records(data);
    let holding: Vec<String> = records.keys().cloned().collect();
    for folder in &holding {
        let mut parent = parent_of(folder);
        while !parent.is_empty() {
            records.entry(parent.to_string()).or_default();
            parent = parent_of(parent);
        }
    }
    let mut records: Vec<_> = records.into_iter().collect();
    // `.sort()`: UTF-16 order, which puts each parent before its children.
    records.sort_by(|a, b| js_cmp(&a.0, &b.0));
    // Not recursive, so that any collision fails.
    for (folder, _) in &records {
        let dir = path_join(&[root, folder]);
        fs::create_dir(&dir).map_err(|e| failure(&e, "mkdir", &dir))?;
    }
    let mut line = Vec::new();
    let mut folders = Vec::with_capacity(records.len());
    for (path, records) in records {
        let file = open_for_writing(&path_join(&[root, &path, "items.ndjson"]), false)?;
        let mut file = BufWriter::with_capacity(256 * 1024, file);
        let mut hash = Sha256::new();
        for record in &records {
            line.clear();
            to_js_json_writer(&mut line, record).map_err(|error| {
                ReviewStoreError::Invalid(format!(
                    "Cannot store {} item {} of folder \"{path}\": {error}",
                    record.f, record.i
                ))
            })?;
            *json_chars += html_chars(&String::from_utf8_lossy(&line));
            line.push(b'\n');
            hash.update(&line);
            file.write_all(&line)?;
        }
        file.flush()?;
        folders.push(Folder {
            path,
            records: records.len(),
            digest: hex::encode(hash.finalize()),
        });
    }
    Ok(folders)
}

// @topic review-tree-partitioning
/// Writes `<out>/report/` and, when the review has a history, `<out>/history.json`, never
/// overwriting. The review is borrowed mutably to serialize it without its containers; it is
/// unchanged on return.
pub fn write_review_tree(
    out: &Path,
    data: &mut ReviewViewsData,
) -> Result<WrittenReview, ReviewStoreError> {
    let out_text = out.to_string_lossy();
    fs::create_dir_all(out).map_err(|e| failure(&e, "mkdir", &out_text))?;
    let root = path_join(&[&out_text, "report"]);
    let mut json_chars = 0;
    let folders = write_items(&root, data, &mut json_chars)?;

    let mut history_digest = None;
    if let Some(history) = &data.history {
        let text = to_js_json_string(history).map_err(io::Error::from)?;
        open_for_writing(&path_join(&[&out_text, "history.json"]), false)?
            .write_all(text.as_bytes())?;
        json_chars += html_chars(&text);
        history_digest = Some(sha256_hex(text.as_bytes()));
    }

    // Children before parents, so that each manifest can name its children's digests.
    let mut children: HashMap<&str, Vec<Child>> = HashMap::new();
    let mut digest = String::new();
    for folder in folders.iter().rev() {
        let path = folder.path.as_str();
        let mut own = children.remove(path).unwrap_or_default();
        own.reverse();
        let mut manifest = Manifest {
            format: None,
            path,
            digest: &folder.digest,
            records: folder.records,
            children: &own,
            repository: None,
            history: None,
        };
        let text = if path.is_empty() {
            manifest.format = Some(REVIEW_TREE_FORMAT);
            manifest.history = history_digest.as_deref();
            with_repository(data, |repository| {
                to_js_json_string(&Manifest {
                    repository: Some(repository),
                    ..manifest
                })
            })
        } else {
            to_js_json_string(&manifest)
        }
        .map_err(io::Error::from)?;
        open_for_writing(&path_join(&[&root, path, "folder.json"]), false)?
            .write_all(text.as_bytes())?;
        digest = sha256_hex(text.as_bytes());
        if path.is_empty() {
            json_chars += html_chars(&text);
        } else {
            let parent = parent_of(path);
            let name = path[parent.len()..].trim_start_matches('/').to_string();
            children.entry(parent).or_default().push(Child {
                name,
                digest: digest.clone(),
            });
        }
    }
    Ok(WrittenReview { digest, json_chars })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::review_store::read_review_report;
    use serde_json::Value;

    /// The review and what `writeReviewReport` gives for it. The root digest covers every file
    /// through the manifests, and reading verifies the files against them.
    #[test]
    fn a_written_review_is_the_one_typescript_writes() {
        let case: Value = serde_json::from_str(include_str!("review_writer_case.json")).unwrap();
        let mut data: ReviewViewsData = serde_json::from_value(case["data"].clone()).unwrap();
        // The file lists integer-like keys first, as JavaScript does. A map filled in any other
        // order must still be stored that way.
        for key in ["2", "10"] {
            let head = &mut data.review.sources.head;
            let text = head.shift_remove(key).unwrap();
            head.insert(key.to_string(), text);
        }
        let functions = &mut data.decisions.as_mut().unwrap().head.functions;
        let function = functions.shift_remove("7").unwrap();
        functions.insert("7".to_string(), function);
        for expected in [&case["withHistory"], &case["withoutHistory"]] {
            let tmp = tempfile::tempdir().unwrap();
            let out = tmp.path().join("review");
            let before = data.clone();
            let written = write_review_tree(&out, &mut data).unwrap();
            assert_eq!(data, before);
            assert_eq!(written.digest, expected["digest"].as_str().unwrap());
            assert_eq!(written.json_chars as u64, expected["jsonChars"]);
            let read = read_review_report(&out).unwrap();
            assert_eq!(read.data, data);
            assert_eq!(out.join("history.json").exists(), data.history.is_some());
            assert_eq!(
                write_review_tree(&out, &mut data).unwrap_err().to_string(),
                format!(
                    "EEXIST: file already exists, mkdir '{}'",
                    out.join("report").display()
                )
            );
            data.history = None;
        }
    }

    /// Every path an item can be filed under, replaced by `evil` of it.
    fn crafted(value: &mut Value, evil: &dyn Fn(&str) -> String) {
        match value {
            Value::Object(object) => {
                for (key, item) in object.iter_mut() {
                    match item {
                        Value::String(path)
                            if ["file", "path", "entryFile", "manifest"]
                                .contains(&key.as_str()) =>
                        {
                            *path = evil(path);
                        }
                        Value::Array(paths) if key == "inventory" => {
                            for path in paths {
                                if let Value::String(path) = path {
                                    *path = evil(path);
                                }
                            }
                        }
                        Value::Object(sources) if key == "sources" => {
                            for side in sources.values_mut().filter_map(Value::as_object_mut) {
                                *side = std::mem::take(side)
                                    .into_iter()
                                    .map(|(path, text)| (evil(&path), text))
                                    .collect();
                            }
                        }
                        other => crafted(other, evil),
                    }
                }
            }
            Value::Array(items) => items.iter_mut().for_each(|item| crafted(item, evil)),
            _ => {}
        }
    }

    fn files_under(dir: &Path, found: &mut Vec<String>) {
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                files_under(&path, found);
            } else {
                found.push(path.to_string_lossy().into_owned());
            }
        }
    }

    #[test]
    fn crafted_file_names_create_nothing_outside_the_report() {
        let case: Value = serde_json::from_str(include_str!("review_writer_case.json")).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let absolute = format!("{}/absolute/", tmp.path().display());
        for (at, prefix) in ["../../up/", "./dot/", "empty//", &absolute]
            .into_iter()
            .enumerate()
        {
            let mut json = case["data"].clone();
            crafted(&mut json, &|path| format!("{prefix}{path}"));
            let mut data: ReviewViewsData = serde_json::from_value(json).unwrap();
            let nest = tmp.path().join(at.to_string());
            let out = nest.join("a/review");
            write_review_tree(&out, &mut data).unwrap();

            let mut found = Vec::new();
            files_under(tmp.path(), &mut found);
            found.retain(|path| path.starts_with(&*nest.to_string_lossy()));
            found.sort();
            let expected = ["history.json", "report/folder.json", "report/items.ndjson"]
                .map(|file| out.join(file).to_string_lossy().into_owned());
            assert_eq!(found, expected, "{prefix}");
            assert!(!tmp.path().join("absolute").exists());
            // Every record family is among them, so each one's path went through the rule.
            let items = fs::read_to_string(out.join("report/items.ndjson")).unwrap();
            let families: std::collections::HashSet<String> = items
                .lines()
                .map(|line| serde_json::from_str::<Value>(line).unwrap()["f"].to_string())
                .collect();
            assert_eq!(families.len(), 22, "{families:?}");
        }
    }

    #[test]
    fn items_ndjson_writes_numbers_with_javascript_notation() {
        let case: Value = serde_json::from_str(include_str!("review_writer_case.json")).unwrap();
        let mut json = case["data"].clone();
        let gate = |id: &str, text: &str, value: f64| {
            serde_json::json!({
                "id": id,
                "kind": "if",
                "purpose": "branch",
                "location": { "file": "x.ts", "line": 1, "endLine": 1, "column": 1 },
                "parents": [],
                "region": [],
                "condition": {
                    "kind": "literal",
                    "text": text,
                    "refs": [],
                    "location": { "file": "x.ts", "line": 1, "endLine": 1, "column": 1 },
                    "value": value
                }
            })
        };
        json["decisions"]["head"]["functions"]["7"]["gates"] = serde_json::json!([
            gate("g1", "0.000001", 0.000001),
            gate("g2", "1e-7", 1e-7),
            gate("g3", "1e21", 1e21),
        ]);
        let mut data: ReviewViewsData = serde_json::from_value(json).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        write_review_tree(tmp.path(), &mut data).unwrap();
        let items = fs::read_to_string(tmp.path().join("report/items.ndjson")).unwrap();
        assert!(items.contains("\"value\":0.000001"), "{items}");
        assert!(items.contains("\"value\":1e-7"), "{items}");
        assert!(items.contains("\"value\":1e+21"), "{items}");
    }

    #[test]
    fn before_m13_existing_file_keeps_writer_override() {
        let error = io::Error::from(ErrorKind::AlreadyExists);
        let ReviewStoreError::Invalid(message) = failure(&error, "open", "/review/report") else {
            panic!("existing file must be an invalid review")
        };
        assert_eq!(
            message,
            "EEXIST: file already exists, open '/review/report'"
        );
    }
}
