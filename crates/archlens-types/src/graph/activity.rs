//! Shared Git activity input records, commit ids, and rename-tracking identity map.

use std::collections::{HashMap, HashSet, VecDeque};

use crate::EngineSnapshot;

pub const COMMIT_ID_PREFIX: &str = "git-commit:";

// @topic git-history-parsing
/// Traversal mode for the shared Git commit series.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum HistoryMode {
    #[default]
    Landings,
    Direct,
}

// @topic git-history-parsing
/// One file delta inside a captured activity commit.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActivityDelta {
    pub old_path: Option<String>,
    pub new_path: Option<String>,
    pub added: Option<u64>,
    pub deleted: Option<u64>,
    pub binary: bool,
}

// @topic git-history-parsing
/// One commit in the shared Git activity series, oldest first.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActivityCommit {
    pub id: String,
    pub lineage_only: bool,
    pub parents: Vec<String>,
    pub author_date: String,
    pub commit_date: String,
    pub title: String,
    pub files: Vec<ActivityDelta>,
}

impl ActivityCommit {
    pub fn is_lineage_only(&self) -> bool {
        self.lineage_only
    }
}

// @topic git-history-parsing
pub fn commit_entity_id(sha: &str) -> String {
    format!("{COMMIT_ID_PREFIX}{sha}")
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LivePath<'a> {
    Single(&'a str),
    Ambiguous,
}

type LiveMap<'a> = HashMap<&'a str, LivePath<'a>>;

fn non_empty(path: Option<&str>) -> Option<&str> {
    path.filter(|p| !p.is_empty())
}

fn merge_entry<'a>(target: &mut LiveMap<'a>, key: &'a str, value: LivePath<'a>) {
    target
        .entry(key)
        .and_modify(|cur| {
            if *cur != value {
                *cur = LivePath::Ambiguous;
            }
        })
        .or_insert(value);
}

// Resolve every delta against the same post-commit paths before reversing renames.
fn apply_commit<'a>(live: &mut LiveMap<'a>, files: &'a [ActivityDelta]) -> Vec<Option<String>> {
    let resolved: Vec<_> = files
        .iter()
        .map(|d| non_empty(d.new_path.as_deref()).and_then(|p| live.get(p).copied()))
        .collect();
    for d in files {
        if let Some(new) = non_empty(d.new_path.as_deref())
            && non_empty(d.old_path.as_deref()) != Some(new)
        {
            live.remove(new);
        }
    }
    for (d, target) in files.iter().zip(&resolved) {
        if let (Some(old), Some(new), Some(path)) = (
            non_empty(d.old_path.as_deref()),
            non_empty(d.new_path.as_deref()),
            *target,
        ) && old != new
        {
            merge_entry(live, old, path);
        }
    }
    resolved
        .into_iter()
        .map(|t| match t {
            Some(LivePath::Single(path)) => Some(path.to_string()),
            _ => None,
        })
        .collect()
}

// @topic cochange-statistics
/// Resolve each delta in `commits` (oldest first) to its `head`-relative path, following
/// detected renames along real parents without conflating path reuse or branches.
pub fn activity_identities(
    head: &EngineSnapshot,
    commits: &[ActivityCommit],
) -> Vec<Vec<Option<String>>> {
    let n = commits.len();
    let mut out: Vec<_> = commits.iter().map(|c| vec![None; c.files.len()]).collect();
    if n == 0 {
        return out;
    }
    let head_files: HashSet<&str> = head
        .files
        .keys()
        .chain(head.links.keys())
        .chain(
            head.uncaptured
                .iter()
                .filter(|entry| entry.kind == "file")
                .map(|entry| &entry.path),
        )
        .map(String::as_str)
        .collect();
    let mut head_live = LiveMap::new();
    let mut index_by_id = HashMap::with_capacity(n);
    for (i, c) in commits.iter().enumerate() {
        index_by_id.entry(c.id.as_str()).or_insert(i);
        for d in &c.files {
            for p in [
                non_empty(d.new_path.as_deref()),
                non_empty(d.old_path.as_deref()),
            ]
            .into_iter()
            .flatten()
            {
                if head_files.contains(p) {
                    head_live.insert(p, LivePath::Single(p));
                }
            }
        }
    }
    let mut pending = vec![0usize; n];
    let parents: Vec<Vec<usize>> = commits
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let mut seen = HashSet::new();
            c.parents
                .iter()
                .filter_map(|id| index_by_id.get(id.as_str()).copied())
                .filter(|&p| p != i && seen.insert(p))
                .inspect(|&p| pending[p] += 1)
                .collect()
        })
        .collect();
    let mut incoming: Vec<Option<LiveMap<'_>>> = (0..n).map(|_| None).collect();
    let mut ready = VecDeque::new();
    for (i, &count) in pending.iter().enumerate() {
        if count == 0 {
            incoming[i] = Some(head_live.clone());
            ready.push_back(i);
        }
    }
    while let Some(i) = ready.pop_front() {
        let mut live = incoming[i].take().unwrap_or_default();
        out[i] = apply_commit(&mut live, &commits[i].files);
        let last = parents[i].len().checked_sub(1);
        for (pi, &parent) in parents[i].iter().enumerate() {
            let sent = if Some(pi) == last {
                std::mem::take(&mut live)
            } else {
                live.clone()
            };
            match &mut incoming[parent] {
                Some(existing) => {
                    for (k, v) in sent {
                        merge_entry(existing, k, v);
                    }
                }
                slot @ None => *slot = Some(sent),
            }
            pending[parent] -= 1;
            if pending[parent] == 0 {
                ready.push_back(parent);
            }
        }
    }
    out
}
