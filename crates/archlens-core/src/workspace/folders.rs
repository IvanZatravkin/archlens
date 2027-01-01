//! Mirrors `src/workspace/folders.ts`.

use std::cell::RefCell;
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use indexmap::IndexMap;
use regex::Regex;

use crate::js::utf16_len;
use crate::model::{Artifact, FileDelta, FileInfo, ReviewViewsData};
use crate::workspace::history::chain_renames;
use crate::workspace::model::{ChangeEvent, HistoryData};

pub const DEFAULT_FOLDER_DEPTH: u32 = 3;

// Both patterns run on ASCII-lowercased paths: Rust's case-insensitive matching would also fold
// characters such as U+017F, which the JavaScript patterns do not.
static NON_PRODUCTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?:^|/)(?:tests?|__tests__|generated|__generated__)/|\.(?:test|spec|e2e|pw|generated)\.[^/]*$",
    )
    .expect("a valid pattern")
});
static SCRIPT_FILE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\.(?:[cm]?tsx?|[cm]?jsx?)$").expect("a valid pattern"));

struct FolderBucket {
    key: String,
    candidates: Vec<String>,
    idx: usize,
}

fn bucket_for_path(file: &str, roots: &[String], depth: u32) -> FolderBucket {
    let slashed = file.replace('\\', "/");
    let norm = slashed.strip_prefix("./").unwrap_or(&slashed);
    let pkg_root = roots
        .iter()
        .find(|root| {
            norm.strip_prefix(root.as_str())
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
        })
        .map_or("", String::as_str);
    let inner = if pkg_root.is_empty() {
        norm
    } else {
        norm.get(pkg_root.len() + 1..).unwrap_or("")
    };
    let has_src = inner.starts_with("src/");
    let rel = if has_src { &inner[4..] } else { inner };
    let mut dirs: Vec<&str> = rel.split('/').collect();
    dirs.pop();
    dirs.truncate(depth as usize);
    let sub = dirs.join("/");
    let key = format!("{pkg_root}\0{}\0{sub}", u8::from(has_src));

    let mut candidates = Vec::new();
    if pkg_root.is_empty() {
        if sub.is_empty() {
            candidates.push("(root)".to_string());
            if has_src {
                candidates.push("src".to_string());
            }
        } else {
            candidates.push(sub.clone());
            if has_src {
                candidates.push(format!("src/{sub}"));
            }
        }
    } else {
        let segments: Vec<&str> = pkg_root.split('/').collect();
        let suffixes = (0..segments.len()).map(|k| segments[segments.len() - 1 - k..].join("/"));
        if sub.is_empty() {
            candidates.push("(root)".to_string());
            candidates.extend(suffixes);
            if has_src {
                candidates.push(format!("{pkg_root}/src"));
            }
        } else {
            candidates.push(sub.clone());
            candidates.extend(suffixes.map(|s| format!("{s}/{sub}")));
            if has_src {
                candidates.push(format!("{pkg_root}/src/{sub}"));
            }
        }
    }
    FolderBucket {
        key,
        candidates,
        idx: 0,
    }
}

fn resolve_buckets(mut buckets: IndexMap<String, FolderBucket>) -> IndexMap<String, String> {
    loop {
        let mut by_label: HashMap<&str, usize> = HashMap::new();
        for bucket in buckets.values() {
            *by_label.entry(&bucket.candidates[bucket.idx]).or_default() += 1;
        }
        let clashing: Vec<bool> = buckets
            .values()
            .map(|b| by_label[b.candidates[b.idx].as_str()] > 1)
            .collect();
        let mut advanced = false;
        for (bucket, clashes) in buckets.values_mut().zip(clashing) {
            if clashes && bucket.idx + 1 < bucket.candidates.len() {
                bucket.idx += 1;
                advanced = true;
            }
        }
        if !advanced {
            break;
        }
    }
    buckets
        .into_iter()
        .map(|(key, mut bucket)| (key, bucket.candidates.swap_remove(bucket.idx)))
        .collect()
}

/// The parts of a report that folder labels and history order come from: what TypeScript reads of
/// its `Partial<ReviewViewsData>`, where an absent part answers as an empty one does.
#[derive(Clone, Copy, Debug, Default)]
pub struct FolderInput<'a> {
    pub module_roots: &'a [String],
    /// `review.files`.
    pub files: &'a [FileDelta],
    pub artifacts: &'a [Artifact],
    pub history: Option<&'a HistoryData>,
}

impl<'a> From<&'a ReviewViewsData> for FolderInput<'a> {
    fn from(data: &'a ReviewViewsData) -> Self {
        Self {
            module_roots: data.module_roots.as_deref().unwrap_or_default(),
            files: &data.review.files,
            artifacts: &data.artifacts,
            history: data.history.as_ref(),
        }
    }
}

// @topic cochange-statistics
/// History events oldest first, every file named by its newest path.
pub fn ordered_chained_history<'a>(input: impl Into<FolderInput<'a>>) -> Vec<ChangeEvent> {
    let Some(history) = input.into().history.filter(|h| !h.events.is_empty()) else {
        return Vec::new();
    };
    let mut events = history.events.clone();
    events.sort_by_key(|e| e.order.unwrap_or(0));
    chain_renames(&HistoryData {
        events,
        ..history.clone()
    })
    .events
}

fn is_test_or_generated(info: &FileInfo) -> bool {
    info.test || info.generated
}

fn collect_report_paths(input: FolderInput<'_>) -> Vec<String> {
    let artifacts = input.artifacts;
    let head_category: HashMap<&str, &str> = artifacts
        .iter()
        .map(|a| (a.path.as_str(), a.category.as_str()))
        .collect();
    let base_category: HashMap<&str, &str> = artifacts
        .iter()
        .map(|a| {
            let path = a.previous_path.as_ref().unwrap_or(&a.path);
            (path.as_str(), a.category.as_str())
        })
        .collect();
    let mut renames: HashMap<&str, &str> = HashMap::new();
    let mut known: HashSet<&str> = HashSet::new();
    let mut production: HashSet<&str> = HashSet::new();
    let mut out = Vec::new();

    for file in input.files {
        let FileDelta {
            path,
            previous_path,
            before,
            after,
            ..
        } = file;
        let previous = previous_path.as_deref().filter(|p| !p.is_empty());
        known.insert(path);
        if let Some(previous) = previous {
            known.insert(previous);
            if previous != path {
                renames.insert(previous, path);
            }
        }
        if !artifacts.is_empty() {
            let code = |side: &Option<FileInfo>, categories: &HashMap<&str, &str>| {
                side.as_ref().is_some_and(|info| {
                    categories.get(info.path.as_str()) == Some(&"code")
                        && !is_test_or_generated(info)
                })
            };
            let base_ok = code(before, &base_category);
            let head_ok = code(after, &head_category);
            if (base_ok && !head_ok && after.is_some())
                || (!head_ok && !(base_ok && after.is_none()))
            {
                continue;
            }
        } else if after
            .as_ref()
            .or(before.as_ref())
            .is_some_and(is_test_or_generated)
        {
            continue;
        }
        production.insert(path);
        out.push(path.clone());
        if let Some(previous) = previous.filter(|p| p != path) {
            out.push(previous.to_string());
        }
    }

    if let Some(history) = input.history.filter(|h| !h.events.is_empty()) {
        let is_production = |p: &str| {
            let lower = p.to_ascii_lowercase();
            production.contains(renames.get(p).copied().unwrap_or(p))
                || (!known.contains(p)
                    && SCRIPT_FILE.is_match(&lower)
                    && !NON_PRODUCTION.is_match(&lower))
        };
        let chained = ordered_chained_history(input);
        for event in chained.iter().chain(&history.events) {
            for file in &event.files {
                if is_production(&file.path) {
                    out.push(file.path.clone());
                }
                if let Some(previous) = file.previous_path.as_deref()
                    && !previous.is_empty()
                    && is_production(previous)
                {
                    out.push(previous.to_string());
                }
            }
        }
    }
    out
}

struct DepthLabels {
    resolved: IndexMap<String, String>,
    used: HashSet<String>,
}

/// Depth-bounded folder labels of one report, unique across module roots (`moduleRoots`, `src/`
/// and the repository root), the shortest unique form first. A path the report does not list gets a
/// label when first asked about and that label is then taken, so answers depend on the order of
/// calls: keep one resolver for as long as the report and share it between its readers.
pub struct FolderResolver {
    roots: Vec<String>,
    /// `None` when the report lists no files and no history: then nothing is remembered.
    paths: Option<Vec<String>>,
    by_depth: RefCell<HashMap<u32, DepthLabels>>,
}

impl FolderResolver {
    pub fn new<'a>(input: impl Into<FolderInput<'a>>) -> Self {
        let input = input.into();
        let mut roots: Vec<String> = input
            .module_roots
            .iter()
            .filter(|r| !r.is_empty())
            .cloned()
            .collect();
        roots.sort_by_key(|r| Reverse(utf16_len(r)));
        let listed = !input.files.is_empty() || input.history.is_some_and(|h| !h.events.is_empty());
        Self {
            roots,
            paths: listed.then(|| collect_report_paths(input)),
            by_depth: RefCell::default(),
        }
    }

    /// `folderOf(file, data, depth)`.
    pub fn folder_of(&self, file: &str, depth: u32) -> String {
        let mut bucket = bucket_for_path(file, &self.roots, depth);
        let Some(paths) = &self.paths else {
            return bucket.candidates.swap_remove(0);
        };
        let mut by_depth = self.by_depth.borrow_mut();
        let labels = by_depth.entry(depth).or_insert_with(|| {
            let mut buckets = IndexMap::new();
            for path in paths {
                let found = bucket_for_path(path, &self.roots, depth);
                buckets.entry(found.key.clone()).or_insert(found);
            }
            let resolved = resolve_buckets(buckets);
            let used = resolved.values().cloned().collect();
            DepthLabels { resolved, used }
        });
        if let Some(label) = labels.resolved.get(&bucket.key) {
            return label.clone();
        }
        let free = bucket
            .candidates
            .iter()
            .position(|c| !labels.used.contains(c))
            .unwrap_or(bucket.candidates.len() - 1);
        let chosen = bucket.candidates.swap_remove(free);
        labels.used.insert(chosen.clone());
        labels.resolved.insert(bucket.key, chosen.clone());
        chosen
    }
}

#[cfg(test)]
mod tests {
    //! Expected values are what `dist` of `src/workspace/folders.ts` answers for the same calls.
    use super::*;

    #[test]
    fn earlier_calls_take_labels_from_later_ones() {
        let answers = |asked: [&str; 2]| {
            let resolver = FolderResolver {
                roots: Vec::new(),
                paths: Some(vec!["src/x/a.ts".to_string()]),
                by_depth: RefCell::default(),
            };
            asked.map(|file| resolver.folder_of(file, DEFAULT_FOLDER_DEPTH))
        };
        assert_eq!(answers(["src/y/a.ts", "y/b.ts"]), ["y", "y"]);
        assert_eq!(answers(["y/b.ts", "src/y/a.ts"]), ["y", "src/y"]);
    }
}
