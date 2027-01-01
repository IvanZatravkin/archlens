//! Reads folder-tree review storage (`archlens-review-tree/1`), the reading half of
//! `src/review/stored.ts`; `review_writer` writes it.

use std::fs::{self, File};
use std::io::{BufRead, BufReader, ErrorKind};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use archlens_core::js::{
    as_javascript, json_parse, node_fs_error_or_display, path_dirname, path_join, path_resolve,
};
use archlens_core::validate::safe_integer;
use archlens_core::{
    REVIEW_TREE_FORMAT, ReviewComposer, ReviewViewsData, StoredRecord, TypedComposer,
};
use archlens_engine::sha256_hex;
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use thiserror::Error;

// @topic review-tree-partitioning
#[derive(Debug, Error)]
pub enum ReviewStoreError {
    #[error("{0}")]
    Invalid(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

// @topic review-tree-partitioning
#[derive(Clone, Debug)]
pub struct StoredReview {
    pub data: ReviewViewsData,
    pub digest: String,
    pub json_chars: usize,
}

/// Length in UTF-16 units of this JSON once escaped for embedding in HTML.
pub(crate) fn html_chars(json: &str) -> usize {
    // One unit for each character and a second for one of four bytes; `<`, `>` and `&` grow by five.
    let units: usize = json
        .bytes()
        .map(|b| {
            usize::from(b & 0xC0 != 0x80)
                + usize::from(b >= 0xF0)
                + 5 * usize::from(matches!(b, b'<' | b'>' | b'&'))
        })
        .sum();
    // So do the two line separators.
    units + 5 * (json.matches('\u{2028}').count() + json.matches('\u{2029}').count())
}

/// One line of `items.ndjson`, read as `JSON.parse` reads it.
fn parse_record(line: &str) -> Option<StoredRecord> {
    // Straight from the text, so that `v` is built once. A line this refuses, such as one with a
    // repeated key or an index written as `1.0`, is for `json_parse` to decide.
    if let Ok(mut record) = serde_json::from_str::<StoredRecord>(line) {
        as_javascript(&mut record.v);
        return Some(record);
    }
    serde_json::from_value(json_parse(line).ok()?).ok()
}

fn valid_child_name(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".." && !name.contains('/') && !name.contains('\\')
}

// @topic review-tree-partitioning
/// Read and verify an `archlens-review-tree/1` folder-tree report back into `StoredReview`.
pub fn read_review_report(given: &Path) -> Result<StoredReview, ReviewStoreError> {
    if let Some(report) = read_typed(given) {
        return Ok(report);
    }
    // Anything the typed reading cannot take is read as JSON, which also words the refusal.
    let (mut val, digest, json_chars) = read_review_value(given)?;
    accept_partial_repository(&mut val);
    let data = review_data(&val, given)?;
    Ok(StoredReview {
        data,
        digest,
        json_chars,
    })
}

/// Fills fields that TypeScript readers treat as optional when a saved review leaves them out,
/// and drops an incomplete `decisions` object (missing or null `base`/`head`).
fn accept_partial_repository(value: &mut Value) {
    let Some(map) = value.as_object_mut() else {
        return;
    };
    for (key, default) in [
        ("title", Value::String("repository".to_string())),
        ("note", Value::String(String::new())),
        ("inventoryComplete", Value::Bool(false)),
    ] {
        if matches!(map.get(key), None | Some(Value::Null)) {
            map.insert(key.to_string(), default);
        }
    }
    if let Some(Value::Object(decisions)) = map.get("decisions") {
        let present = |key: &str| decisions.get(key).is_some_and(|v| !v.is_null());
        if !present("base") || !present("head") {
            map.remove("decisions");
        }
    }
}

/// Reads a sound report straight into the model, which takes a fraction of the memory of its JSON.
fn read_typed(given: &Path) -> Option<StoredReview> {
    let mut composer = TypedComposer::default();
    let tree = read_tree(given, &mut |at| composer.add(at.record)).ok()?;
    let mut repository = tree.repository;
    let mut json_chars = tree.json_chars;
    if let Some(expected) = &tree.history {
        let (history, chars) = read_history(&tree.dir, expected).ok()?;
        repository
            .as_object_mut()?
            .insert("history".to_string(), history);
        json_chars += chars;
    }
    Some(StoredReview {
        data: composer.finish(repository)?,
        digest: tree.digest,
        json_chars,
    })
}

/// The report as the model holds it, or which of its fields does not fit.
fn review_data(value: &Value, given: &Path) -> Result<ReviewViewsData, ReviewStoreError> {
    ReviewViewsData::deserialize(value).map_err(|error| {
        // A second pass, only on failure, to learn where the first one stopped.
        let field = serde_path_to_error::deserialize::<_, ReviewViewsData>(value)
            .err()
            .map_or_else(|| ".".to_string(), |located| located.path().to_string());
        ReviewStoreError::Invalid(format!(
            "Invalid ReviewViewsData in {} at {field}: {error}",
            given.display()
        ))
    })
}

fn old_format(file: &str) -> ReviewStoreError {
    ReviewStoreError::Invalid(format!(
        "{file} is a single-file ArchLens review, the format before folder-tree reports. Run archlens-review again to regenerate it."
    ))
}

/// A failed file system call, worded as Node words it.
fn fs_failure(error: &std::io::Error, syscall: &str, path: &str) -> ReviewStoreError {
    // Node opens a directory and fails only on reading it, without naming it.
    ReviewStoreError::Invalid(if error.kind() == ErrorKind::IsADirectory {
        "EISDIR: illegal operation on a directory, read".to_string()
    } else {
        node_fs_error_or_display(error, syscall, path)
    })
}

/// The file as `readFileSync(path, 'utf8')` returns it: invalid bytes are replaced.
fn read_text(path: &str) -> Result<String, ReviewStoreError> {
    let bytes = fs::read(path).map_err(|e| fs_failure(&e, "open", path))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// A manifest's digest, its record count, and each child's name and digest.
type Manifest<'a> = (&'a str, f64, Vec<(&'a str, &'a str)>);

/// A manifest whose child names are single path segments, so reading never leaves the report.
fn valid_manifest(manifest: &Value) -> Option<Manifest<'_>> {
    let digest = manifest.get("digest")?.as_str()?;
    let records = safe_integer(manifest.get("records"))?;
    let children = manifest
        .get("children")?
        .as_array()?
        .iter()
        .map(|child| {
            let name = child.get("name")?.as_str()?;
            let digest = child.get("digest")?.as_str()?;
            valid_child_name(name).then_some((name, digest))
        })
        .collect::<Option<Vec<_>>>()?;
    Some((digest, records, children))
}

// @topic review-tree-partitioning
/// Which file was read, to tell later whether it is still that one, unchanged.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FileStamp {
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
    #[cfg(unix)]
    changed: (i64, i64),
    len: u64,
    modified: Option<SystemTime>,
}

impl FileStamp {
    /// The stamp of an open file, so that no other file can take its path in between.
    pub fn of(file: &File) -> std::io::Result<Self> {
        let meta = file.metadata()?;
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Ok(Self {
            #[cfg(unix)]
            device: meta.dev(),
            #[cfg(unix)]
            inode: meta.ino(),
            #[cfg(unix)]
            changed: (meta.ctime(), meta.ctime_nsec()),
            len: meta.len(),
            modified: meta.modified().ok(),
        })
    }
}

// @topic review-tree-partitioning
/// One record and where it lies, so that it can be read again.
pub struct RecordAt<'a> {
    pub folder: &'a str,
    /// The folder's `items.ndjson`, as it was before its first byte was read.
    pub file: FileStamp,
    pub offset: u64,
    /// The stored line without its newline.
    pub line: &'a [u8],
    pub record: StoredRecord,
}

// @topic review-tree-partitioning
/// What is left of a report once its records are visited.
pub struct ReviewRoot {
    /// The report/ folder.
    pub report: PathBuf,
    /// report/folder.json, as it was before it was read.
    pub manifest: FileStamp,
    pub digest: String,
    /// The report data with its record containers empty.
    pub repository: Value,
    pub history: Option<Value>,
}

// @topic review-tree-partitioning
/// Verifies a report as [`read_review_value`] does, handing over one record at a time.
///
/// A folder's records arrive before its digest is checked, so nothing taken from `each` may be
/// used until this returns `Ok`. Records are not checked against each other or the repository:
/// that is the composer's part, and `each` returns `false` to refuse one.
pub fn visit_review(
    given: &Path,
    each: &mut dyn FnMut(RecordAt<'_>) -> bool,
) -> Result<ReviewRoot, ReviewStoreError> {
    let tree = read_tree(given, each)?;
    let history = match &tree.history {
        Some(expected) => Some(read_history(&tree.dir, expected)?.0),
        None => None,
    };
    Ok(ReviewRoot {
        report: PathBuf::from(tree.root),
        manifest: tree.manifest,
        digest: tree.digest,
        repository: tree.repository,
        history,
    })
}

struct TreeReader<'a> {
    root: String,
    /// The report directory, as messages name it.
    dir: String,
    /// Takes each record; `false` when the report cannot hold it.
    add: &'a mut dyn FnMut(RecordAt<'_>) -> bool,
    json_chars: usize,
}

impl TreeReader<'_> {
    fn changed(&self, folder: &str) -> ReviewStoreError {
        ReviewStoreError::Invalid(format!(
            "Review report folder \"{}\" in {} does not match its digest: it was changed or is incomplete. Run archlens-review again to regenerate it.",
            if folder.is_empty() { "." } else { folder },
            self.dir
        ))
    }

    /// Adds one folder's records; returns the digest of its file and how many lines it holds.
    fn read_lines(&mut self, folder: &str) -> Result<(String, usize), ReviewStoreError> {
        let path = path_join(&[&self.root, folder, "items.ndjson"]);
        let file = File::open(&path).map_err(|e| fs_failure(&e, "open", &path))?;
        let mut reader = BufReader::with_capacity(256 * 1024, file);
        let mut hasher = Sha256::new();
        let stamp = FileStamp::of(reader.get_ref()).map_err(|e| fs_failure(&e, "fstat", &path))?;
        let mut bytes = Vec::new();
        let mut count = 0usize;
        let mut offset = 0u64;
        loop {
            bytes.clear();
            let read = reader
                .read_until(b'\n', &mut bytes)
                .map_err(|e| fs_failure(&e, "read", &path))?;
            if read == 0 {
                break;
            }
            hasher.update(&bytes);
            let stored = bytes.strip_suffix(b"\n").unwrap_or(&bytes);
            let line = String::from_utf8_lossy(stored);
            let record = parse_record(&line).ok_or_else(|| self.changed(folder))?;
            let at = RecordAt {
                folder,
                file: stamp,
                offset,
                line: stored,
                record,
            };
            if !(self.add)(at) {
                return Err(self.changed(folder));
            }
            self.json_chars += html_chars(&line);
            count += 1;
            offset += read as u64;
        }
        Ok((hex::encode(hasher.finalize()), count))
    }

    fn visit(
        &mut self,
        folder: &str,
        text: &str,
        expected: Option<&str>,
    ) -> Result<(), ReviewStoreError> {
        let manifest = json_parse(text).map_err(ReviewStoreError::Invalid)?;
        let (digest, records, children) = valid_manifest(&manifest)
            .filter(|_| expected.is_none_or(|e| sha256_hex(text.as_bytes()) == e))
            .ok_or_else(|| self.changed(folder))?;
        let (read_digest, read_records) = self.read_lines(folder)?;
        if read_digest != digest || read_records as f64 != records {
            return Err(self.changed(folder));
        }
        for (name, digest) in children {
            let sub = if folder.is_empty() {
                name.to_string()
            } else {
                format!("{folder}/{name}")
            };
            let sub_text = read_text(&path_join(&[&self.root, &sub, "folder.json"]))?;
            self.visit(&sub, &sub_text, Some(digest))?;
        }
        Ok(())
    }
}

/// What reading the folders of a report gives besides its records.
struct Tree {
    dir: String,
    root: String,
    manifest: FileStamp,
    /// The report data with its record containers empty.
    repository: Value,
    /// The digest history.json must have, when the report has a history.
    history: Option<String>,
    digest: String,
    json_chars: usize,
}

/// Verifies the folders of a report, given its `--out` directory or its report/ folder, and hands
/// each record to `add`.
fn read_tree(
    given: &Path,
    add: &mut dyn FnMut(RecordAt<'_>) -> bool,
) -> Result<Tree, ReviewStoreError> {
    let given = given.to_string_lossy();
    let stat = fs::metadata(given.as_ref()).map_err(|e| fs_failure(&e, "stat", &given))?;
    if !stat.is_dir() {
        return Err(old_format(&given));
    }
    let inside = Path::new(&path_join(&[&given, "folder.json"])).exists();
    let dir = if inside {
        path_dirname(&given)
    } else {
        given.to_string()
    };
    let root = path_join(&[&dir, "report"]);
    let cwd = std::env::current_dir()?.to_string_lossy().into_owned();
    if inside && path_resolve(&cwd, &[&root]) != path_resolve(&cwd, &[&given]) {
        return Err(ReviewStoreError::Invalid(format!(
            "{given} is one folder of a review report; pass the directory archlens-review wrote (its --out)."
        )));
    }
    let top_path = path_join(&[&root, "folder.json"]);
    if !Path::new(&top_path).exists() {
        return Err(old_format(&given));
    }
    let manifest = File::open(&top_path)
        .and_then(|file| FileStamp::of(&file))
        .map_err(|e| fs_failure(&e, "open", &top_path))?;
    let text = read_text(&top_path)?;
    let mut top = json_parse(&text).map_err(ReviewStoreError::Invalid)?;
    let format = top.get("format").and_then(Value::as_str) == Some(REVIEW_TREE_FORMAT);
    let history = top
        .get("history")
        .and_then(Value::as_str)
        .map(str::to_string);
    let repository = top
        .get_mut("repository")
        .filter(|r| r.is_object() || r.is_array())
        .filter(|_| format)
        .map(Value::take)
        .ok_or_else(|| old_format(&given))?;
    drop(top);
    let mut tree = TreeReader {
        root,
        dir,
        add,
        json_chars: html_chars(&text),
    };
    tree.visit("", &text, None)?;
    Ok(Tree {
        dir: tree.dir,
        root: tree.root,
        manifest,
        repository,
        history,
        digest: sha256_hex(text.as_bytes()),
        json_chars: tree.json_chars,
    })
}

/// history.json as JSON, and its length in the review's HTML.
fn read_history(dir: &str, expected: &str) -> Result<(Value, usize), ReviewStoreError> {
    let history = read_text(&path_join(&[dir, "history.json"]))?;
    if sha256_hex(history.as_bytes()) != expected {
        return Err(ReviewStoreError::Invalid(format!(
            "Review report folder \"history.json\" in {dir} does not match its digest: it was changed or is incomplete. Run archlens-review again to regenerate it."
        )));
    }
    let value = json_parse(&history).map_err(ReviewStoreError::Invalid)?;
    Ok((value, html_chars(&history)))
}

// @topic review-tree-partitioning
/// Read and verify an `archlens-review-tree/1` folder-tree report as raw JSON `Value`, given its
/// `--out` directory or its report/ folder.
pub fn read_review_value(given: &Path) -> Result<(Value, String, usize), ReviewStoreError> {
    let mut composer = ReviewComposer::new(Value::Null);
    let tree = read_tree(given, &mut |at| composer.add(at.record).is_ok())?;
    let mut json_chars = tree.json_chars;
    let mut data = composer
        .holding(tree.repository)
        .finish_value()
        .map_err(|e| ReviewStoreError::Invalid(e.to_string()))?;
    if let Some(expected) = &tree.history {
        let (history, chars) = read_history(&tree.dir, expected)?;
        if let Some(object) = data.as_object_mut() {
            object.insert("history".to_string(), history);
        }
        json_chars += chars;
    }
    Ok((data, tree.digest, json_chars))
}

#[cfg(test)]
mod tests;
