use std::collections::{HashMap, HashSet};

use indexmap::{IndexMap, IndexSet};

use crate::diagram::model::{LinkCount, Site, UnmappedCopy, WorkerCopyPremise, WorkerCopyResult};
use crate::js::js_cmp;
use crate::model::{Edge, Location};
use crate::util::is_source;

/// 2^11 decodings per copy at most; longer names stay unmapped instead of being guessed.
const MAX_SEGMENTS: usize = 12;
pub(super) const UNMAPPED_GROUP: &str = "generated, unmapped";
pub(super) const TYPE_KINDS: [&str; 2] = ["type-import", "type-reference"];

/// Edge kinds that back a `uses`, `types` or `creates` claim; `extends` and `message` are checked
/// separately.
pub(super) fn backing(kind: &str) -> &'static [&'static str] {
    match kind {
        "uses" => &[
            "call",
            "construct",
            "reference",
            "import",
            "reexport",
            "jsx",
        ],
        "types" => &TYPE_KINDS,
        _ => &["construct"],
    }
}

pub(super) struct Link<'a> {
    edge: &'a Edge,
    /// The target is a generated copy counted toward its source file's box.
    via: bool,
}

impl<'a> Link<'a> {
    pub(super) fn new(edge: &'a Edge, via: bool) -> Self {
        Self { edge, via }
    }

    pub(super) fn edge(&self) -> &'a Edge {
        self.edge
    }

    pub(super) fn via(&self) -> bool {
        self.via
    }
}

pub(super) fn site(location: &Location) -> Site {
    Site {
        file: location.file.clone(),
        line: location.line,
    }
}

pub(super) fn count(links: &[&Link]) -> LinkCount {
    let mut distinct = IndexMap::new();
    let mut sites = 0;
    let mut kinds = IndexSet::new();
    for link in links {
        for evidence in &link.edge().evidence {
            distinct.insert(
                format!("{}:{}", evidence.file, evidence.line),
                site(evidence),
            );
            sites += 1;
        }
        kinds.insert(link.edge().kind.clone());
    }
    let mut kinds: Vec<String> = kinds.into_iter().collect();
    kinds.sort_by(|a, b| js_cmp(a, b)); // .sort()
    LinkCount {
        edges: links.len() as u64,
        sites,
        kinds,
        via_copies: links.iter().filter(|l| l.via()).count() as u64,
        samples: distinct.into_values().take(3).collect(),
    }
}

#[derive(Default)]
pub(super) struct Copies<'a> {
    sources: HashMap<&'a str, &'a str>,
    unmapped: HashSet<&'a str>,
    results: Vec<WorkerCopyResult>,
}

impl<'a> Copies<'a> {
    pub(super) fn source(&self, file: &str) -> Option<&'a str> {
        self.sources.get(file).copied()
    }

    pub(super) fn is_unmapped(&self, file: &str) -> bool {
        self.unmapped.contains(file)
    }

    pub(super) fn into_results(self) -> Vec<WorkerCopyResult> {
        self.results
    }
}

fn source_stem(path: &str) -> &str {
    match path.rsplit_once('.') {
        Some((stem, _)) if is_source(path) => stem,
        _ => path,
    }
}

/// Decodes each copy's name against the captured file list; a copy with no or several sources
/// stays unmapped.
pub(super) fn worker_copies<'a>(
    premises: &[WorkerCopyPremise],
    code: &IndexSet<&'a str>,
    generated: &HashSet<&str>,
) -> Copies<'a> {
    let mut copies = Copies::default();
    let mut stems: HashMap<&str, Vec<&'a str>> = HashMap::new();
    for &file in code.iter().filter(|f| !generated.contains(*f)) {
        stems.entry(source_stem(file)).or_default().push(file);
    }
    for premise in premises {
        let directory = premise.directory.trim_end_matches('/');
        let root = premise.source_root.trim_end_matches('/');
        let root = if root == "." { "" } else { root };
        let mut result = WorkerCopyResult {
            premise: premise.clone(),
            mapped: 0,
            unmapped: Vec::new(),
        };
        for &file in code {
            // `slice(0, lastIndexOf('/'))` of a path without a slash drops its last character.
            let parent = match file.rfind('/') {
                Some(slash) => &file[..slash],
                None => file.char_indices().last().map_or("", |(i, _)| &file[..i]),
            };
            if parent != directory {
                continue;
            }
            let mut name = source_stem(file.get(directory.len() + 1..).unwrap_or_default());
            let suffixes = premise.suffixes.iter().flatten();
            if let Some(rest) = suffixes
                .filter_map(|s| name.strip_suffix(s.as_str()))
                .next()
            {
                name = rest;
            }
            let separator = premise.separator.as_str();
            let parts: Vec<&str> = name.split(separator).collect();
            let mut decoded = if parts.len() > MAX_SEGMENTS {
                Vec::new()
            } else {
                vec![parts[0].to_string()]
            };
            for part in &parts[1..] {
                decoded = decoded
                    .iter()
                    .flat_map(|d| [format!("{d}/{part}"), format!("{d}{separator}{part}")])
                    .collect();
            }
            let candidates: Vec<&'a str> = decoded
                .iter()
                .filter_map(|d| {
                    if root.is_empty() {
                        stems.get(d.as_str())
                    } else {
                        stems.get(format!("{root}/{d}").as_str())
                    }
                })
                .flatten()
                .copied()
                .collect();
            if let [source] = candidates[..] {
                copies.sources.insert(file, source);
                result.mapped += 1;
            } else {
                copies.unmapped.insert(file);
                result.unmapped.push(UnmappedCopy {
                    file: file.to_string(),
                    candidates: candidates.into_iter().map(str::to_string).collect(),
                });
            }
        }
        copies.results.push(result);
    }
    copies
}
