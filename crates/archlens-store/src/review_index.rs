//! What the local server holds of a saved review: the repository-level data and where each record
//! lies. Records are read back from the report when asked for, and only from files that are still
//! the ones whose digests were verified.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, BufReader, ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use archlens_core::js::json_parse;
use archlens_core::tree::container_rank;
use archlens_core::{FlowSide, ReviewComposer, StoredRecord};
use serde_json::{Map, Value, json};

use crate::review_store::{FileStamp, ReviewStoreError, visit_review};

/// How much of the record stream is read at a time.
const CHUNK: usize = 1 << 20;

// @topic review-tree-partitioning
#[derive(Debug, thiserror::Error)]
pub enum IndexError {
    #[error("the saved review changed")]
    Changed,
    #[error("I/O error: {0}")]
    Io(io::Error),
}

struct Folder {
    items: PathBuf,
    stamp: FileStamp,
}

#[derive(Clone, Copy)]
struct Line {
    folder: u32,
    length: u32,
    offset: u64,
}

/// The lines of one side, by name.
type Named = [HashMap<String, Line>; 2];

// @topic review-tree-partitioning
pub struct ReviewIndex {
    page: Value,
    digest: String,
    manifest: (PathBuf, FileStamp),
    folders: Vec<Folder>,
    /// The records of `/api/records`, in the order it sends them.
    streamed: Vec<Line>,
    nodes: HashSet<String>,
    sources: Named,
    functions: Named,
    /// The calls of each target, in their stored order.
    calls: [HashMap<String, Vec<(usize, Line)>>; 2],
    changed: AtomicBool,
}

impl ReviewIndex {
    /// Verifies every digest of the report and refuses what [`read_review_value`] refuses.
    ///
    /// [`read_review_value`]: crate::review_store::read_review_value
    pub fn open(given: &Path) -> Result<Self, ReviewStoreError> {
        // The composer checks families, positions and containers; it needs no values for that.
        let mut composer = ReviewComposer::new(Value::Null);
        let mut folders: Vec<(String, FileStamp)> = Vec::new();
        // Each streamed record with its container's rank and its position there.
        let mut ordered: Vec<(usize, usize, Line)> = Vec::new();
        let mut nodes = HashSet::new();
        let mut sources = Named::default();
        let mut functions = Named::default();
        let mut calls: [HashMap<String, Vec<(usize, Line)>>; 2] = Default::default();
        let root = visit_review(given, &mut |at| {
            if folders.last().is_none_or(|(name, _)| name != at.folder) {
                folders.push((at.folder.to_string(), at.file));
            }
            let line = Line {
                folder: (folders.len() - 1) as u32,
                length: at.line.len() as u32,
                offset: at.offset,
            };
            let StoredRecord { f, s, k, i, v } = at.record;
            let side = usize::from(s.as_deref() == Some("head"));
            let text = |key: &str| v.get(key).and_then(Value::as_str).map(str::to_string);
            match (f.as_str(), k) {
                ("source", Some(k)) => {
                    sources[side].insert(k, line);
                }
                ("decisionFunction", Some(k)) => {
                    functions[side].insert(k, line);
                }
                ("decisionCall", _) => {
                    if let Some(target) = text("targetId") {
                        calls[side].entry(target).or_default().push((i, line));
                    }
                }
                _ => {
                    if f == "node" {
                        nodes.extend(text("id"));
                    }
                    if let Some(rank) = container_rank(&f, s.as_deref()) {
                        ordered.push((rank, i, line));
                    }
                }
            }
            composer
                .add(StoredRecord {
                    f,
                    s,
                    k: None,
                    i,
                    v: Value::Null,
                })
                .is_ok()
        })?;
        composer
            .holding(root.repository.clone())
            .finish_value()
            .map_err(|e| ReviewStoreError::Invalid(e.to_string()))?;

        for calls in calls.iter_mut().flat_map(HashMap::values_mut) {
            calls.sort_unstable_by_key(|call| call.0);
        }
        // `partitionReview` lists the root folder first, then each folder where it first meets it.
        let mut met = vec![(usize::MAX, usize::MAX); folders.len()];
        for &(rank, i, line) in &ordered {
            let first = &mut met[line.folder as usize];
            *first = (*first).min((rank, i));
        }
        ordered.sort_unstable_by_key(|&(rank, i, line)| {
            let folder = line.folder as usize;
            (!folders[folder].0.is_empty(), met[folder], rank, i)
        });

        Ok(Self {
            page: slim(root.repository, root.history),
            digest: root.digest,
            manifest: (root.report.join("folder.json"), root.manifest),
            folders: folders
                .into_iter()
                .map(|(name, stamp)| Folder {
                    items: root.report.join(name).join("items.ndjson"),
                    stamp,
                })
                .collect(),
            streamed: ordered.into_iter().map(|(_, _, line)| line).collect(),
            nodes,
            sources,
            functions,
            calls,
            changed: AtomicBool::new(false),
        })
    }

    /// What the served page embeds.
    pub fn page_data(&self) -> &Value {
        &self.page
    }

    /// The report's root digest.
    pub fn digest(&self) -> &str {
        &self.digest
    }

    pub fn fingerprint(&self) -> Option<&str> {
        self.page.get("review")?.get("fingerprint")?.as_str()
    }

    /// Whether a read has found the report changed, or it has been written again since it was
    /// opened.
    pub fn is_stale(&self) -> bool {
        let (path, stamp) = &self.manifest;
        self.changed.load(Ordering::Relaxed)
            || File::open(path)
                .and_then(|file| FileStamp::of(&file))
                .map_or(true, |now| now != *stamp)
    }

    pub fn has_node(&self, id: &str) -> bool {
        self.nodes.contains(id)
    }

    /// The captured text of a file, if the review holds it.
    pub fn source(&self, side: FlowSide, file: &str) -> Result<Option<Value>, IndexError> {
        let Some(&line) = self.sources[usize::from(side == FlowSide::Head)].get(file) else {
            return Ok(None);
        };
        let mut reader = Reader::new(self);
        let value = reader.value(line)?;
        reader.check()?;
        Ok(Some(value))
    }

    /// The calls of a declaration and the functions they need, as `flowSlice` gives them.
    pub fn flow(&self, id: &str) -> Result<Value, IndexError> {
        let mut reader = Reader::new(self);
        let mut side = |side: usize| -> Result<Value, IndexError> {
            let mut calls = Vec::new();
            let mut ids = vec![id.to_string()];
            let mut seen = HashSet::from([id.to_string()]);
            for &(_, line) in self.calls[side].get(id).into_iter().flatten() {
                let call = reader.value(line)?;
                if let Some(owner) = call.get("ownerId").and_then(Value::as_str)
                    && seen.insert(owner.to_string())
                {
                    ids.push(owner.to_string());
                }
                calls.push(call);
            }
            let mut functions = Map::new();
            for key in ids {
                let Some(&line) = self.functions[side].get(&key) else {
                    continue;
                };
                let mut function = reader.value(line)?;
                // A caller gives its contract only; its operations are asked for separately.
                if key != id
                    && let Some(function) = function.as_object_mut()
                {
                    function.insert("operations".to_string(), json!([]));
                    function.insert("gates".to_string(), json!([]));
                }
                functions.insert(key, function);
            }
            Ok(json!({"functions": functions, "calls": calls}))
        };
        let (base, head) = (side(0)?, side(1)?);
        reader.check()?;
        Ok(json!({"schemaVersion": 1, "base": base, "head": head}))
    }

    /// The length of the whole record stream.
    pub fn records_length(&self) -> u64 {
        self.streamed
            .iter()
            .map(|line| u64::from(line.length) + 1)
            .sum()
    }

    /// The stored records without sources and decisions, one a line, about a megabyte at a time.
    pub fn records(self: Arc<Self>) -> Records {
        Records {
            index: self,
            next: 0,
        }
    }

    fn found_changed(&self) -> IndexError {
        self.changed.store(true, Ordering::Relaxed);
        IndexError::Changed
    }

    fn failure(&self, error: io::Error) -> IndexError {
        match error.kind() {
            ErrorKind::NotFound | ErrorKind::UnexpectedEof => self.found_changed(),
            _ => IndexError::Io(error),
        }
    }
}

/// `slimReport`, on the repository-level data of a report.
fn slim(mut page: Value, history: Option<Value>) -> Value {
    if let Some(page) = page.as_object_mut() {
        page.shift_remove("initialFunction");
        page.shift_remove("decisions");
        let workspace = page.entry("workspace").or_insert_with(|| json!({}));
        if let Some(workspace) = workspace.as_object_mut() {
            workspace.insert("lazy".to_string(), Value::Bool(true));
        }
        if let Some(review) = page.get_mut("review").and_then(Value::as_object_mut) {
            review.insert("sources".to_string(), json!({"base": {}, "head": {}}));
        }
        if let Some(history) = history {
            page.insert("history".to_string(), history);
        }
    }
    page
}

/// Reads lines, keeping the last folder's file open. No file stays open between answers, as a
/// report can have more folders than a process may hold files.
struct Reader<'a> {
    index: &'a ReviewIndex,
    open: Option<(u32, BufReader<File>, u64)>,
}

impl<'a> Reader<'a> {
    fn new(index: &'a ReviewIndex) -> Self {
        Self { index, open: None }
    }

    /// That the open file is still as it was verified. Called after reading it, so that what was
    /// read is known to be from before any change.
    fn check(&self) -> Result<(), IndexError> {
        let Some((folder, file, _)) = &self.open else {
            return Ok(());
        };
        let now = FileStamp::of(file.get_ref()).map_err(|e| self.index.failure(e))?;
        if now != self.index.folders[*folder as usize].stamp {
            return Err(self.index.found_changed());
        }
        Ok(())
    }

    fn append(&mut self, line: Line, out: &mut Vec<u8>) -> Result<(), IndexError> {
        if self.open.as_ref().is_none_or(|open| open.0 != line.folder) {
            self.check()?;
            let path = &self.index.folders[line.folder as usize].items;
            let file = File::open(path).map_err(|e| self.index.failure(e))?;
            self.open = Some((line.folder, BufReader::new(file), 0));
            self.check()?;
        }
        let Some((_, file, position)) = &mut self.open else {
            return Err(self.index.found_changed());
        };
        let start = out.len();
        out.resize(start + line.length as usize, 0);
        file.seek_relative(line.offset as i64 - *position as i64)
            .and_then(|()| file.read_exact(&mut out[start..]))
            .map_err(|e| self.index.failure(e))?;
        *position = line.offset + u64::from(line.length);
        Ok(())
    }

    /// The `v` of a record.
    fn value(&mut self, line: Line) -> Result<Value, IndexError> {
        let mut bytes = Vec::new();
        self.append(line, &mut bytes)?;
        json_parse(&String::from_utf8_lossy(&bytes))
            .ok()
            .and_then(|mut record| record.get_mut("v").map(Value::take))
            .ok_or_else(|| self.index.found_changed())
    }
}

// @topic review-tree-partitioning
pub struct Records {
    index: Arc<ReviewIndex>,
    next: usize,
}

impl Iterator for Records {
    type Item = Result<Vec<u8>, IndexError>;

    fn next(&mut self) -> Option<Self::Item> {
        let lines = &self.index.streamed;
        if self.next >= lines.len() {
            return None;
        }
        let mut reader = Reader::new(&self.index);
        let mut chunk = Vec::new();
        while self.next < lines.len() && chunk.len() <= CHUNK {
            if let Err(error) = reader.append(lines[self.next], &mut chunk) {
                return Some(Err(error));
            }
            chunk.push(b'\n');
            self.next += 1;
        }
        Some(reader.check().map(|()| chunk))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::review_store::read_review_value;
    use crate::review_writer::write_review_tree;
    use archlens_core::ReviewViewsData;

    /// An index is handed out only when the whole report verified, so one altered line in the
    /// last folder leaves nothing to serve from the records before it.
    #[test]
    fn an_altered_line_in_the_last_folder_refuses_the_whole_report() {
        let case: Value = serde_json::from_str(include_str!("review_writer_case.json")).unwrap();
        let mut data: ReviewViewsData = serde_json::from_value(case["data"].clone()).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        write_review_tree(tmp.path(), &mut data).unwrap();
        let index = ReviewIndex::open(tmp.path()).unwrap();
        let last = &index.folders.last().unwrap().items;
        assert_ne!(last, &index.folders[0].items);
        let text = std::fs::read_to_string(last).unwrap();
        std::fs::write(last, text.replacen("\"v\":", "\"v\": ", 1)).unwrap();

        let refusal = ReviewIndex::open(tmp.path()).err().unwrap().to_string();
        assert!(refusal.contains("does not match its digest"), "{refusal}");
        assert_eq!(
            refusal,
            read_review_value(tmp.path()).unwrap_err().to_string()
        );
    }
}
