use std::collections::{BTreeMap, HashMap};

use archlens_types::graph::WgslWeslLimit;
use archlens_types::languages::language_for_path;
use archlens_types::{EngineSnapshot, UncapturedEntry, is_js_space};

const UNCAPTURED_REASONS: [&str; 4] = [
    "too-large",
    "over-budget",
    "symlink-not-followed",
    "not-selected",
];

pub(super) const BOTH: &[&str] = &["imports", "site:import"];

#[derive(Clone)]
pub(super) enum Root {
    Open(Option<String>),
    Limited {
        uncaptured_config: bool,
        limit: WgslWeslLimit,
    },
}

pub(super) fn normalize(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|last| *last != "..") => {
                parts.pop();
            }
            _ => parts.push(part),
        }
    }
    parts.join("/")
}

pub(super) fn escapes(path: &str) -> bool {
    path == ".." || path.starts_with("../")
}

pub(super) fn dir_of(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(dir, _)| dir)
}

pub(super) fn join(parts: &[&str]) -> String {
    normalize(&parts.join("/"))
}

/// `snapshotLimits`, without the source-extension filter that every shader path and manifest passes.
fn hides_something(entry: &UncapturedEntry) -> bool {
    let relevant = || {
        let lower = entry.path.to_ascii_lowercase();
        entry.kind == "directory"
            || entry.kind == "symlink"
            || lower.rsplit('/').next() == Some("wesl.toml")
            || language_for_path(&lower).is_some()
    };
    entry.reason != "dependency-or-vcs-directory" && (entry.reason != "not-selected" || relevant())
}

pub(super) fn limit(
    file_path: &str,
    at: Option<(u32, u32)>,
    kind: &str,
    families: &[&str],
    detail: String,
) -> WgslWeslLimit {
    WgslWeslLimit {
        file_path: file_path.to_owned(),
        line: at.map(|(line, _)| line),
        column: at.map(|(_, column)| column),
        target_file: None,
        kind: kind.to_owned(),
        families: families.iter().map(|family| (*family).to_owned()).collect(),
        detail,
    }
}

pub(super) struct ManifestIndex<'a> {
    snapshot: &'a EngineSnapshot,
    uncaptured_files: HashMap<&'a str, &'a UncapturedEntry>,
    uncaptured_dirs: Vec<String>,
    shader_paths: BTreeMap<String, &'a str>,
    manifests: HashMap<String, Option<Root>>,
}

impl<'a> ManifestIndex<'a> {
    pub(super) fn new(snapshot: &'a EngineSnapshot) -> Self {
        let hidden = || {
            snapshot
                .uncaptured
                .iter()
                .filter(|entry| hides_something(entry))
        };
        let uncaptured_files: HashMap<&str, &UncapturedEntry> = hidden()
            .filter(|entry| entry.kind != "directory")
            .map(|entry| (entry.path.as_str(), entry))
            .collect();
        let uncaptured_dirs = hidden()
            .filter(|entry| entry.kind == "directory")
            .map(|entry| normalize(&entry.path))
            .collect();
        let mut known: Vec<&str> = snapshot
            .files
            .keys()
            .map(String::as_str)
            .chain(uncaptured_files.keys().copied())
            .collect();
        known.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        known.dedup();
        let mut shader_paths = BTreeMap::new();
        for file in known {
            let Some((stem, extension)) = file.rsplit_once('.') else {
                continue;
            };
            let extension = extension.to_ascii_lowercase();
            if extension != "wgsl" && extension != "wesl" {
                continue;
            }
            let key = format!("{stem}.{extension}");
            if key == file || !shader_paths.contains_key(&key) {
                shader_paths.insert(key, file);
            }
        }
        Self {
            snapshot,
            uncaptured_files,
            uncaptured_dirs,
            shader_paths,
            manifests: HashMap::new(),
        }
    }

    fn load_manifest(&self, path: &str) -> Option<Root> {
        let uncaptured_config = |detail: String| Root::Limited {
            uncaptured_config: true,
            limit: limit(path, None, "uncaptured", BOTH, detail),
        };
        let parse_error = |line: Option<(u32, u32)>, detail: String| {
            let mut limit = limit(path, line, "parse-error", BOTH, detail);
            limit.column = None;
            Root::Limited {
                uncaptured_config: false,
                limit,
            }
        };
        if let Some(entry) = self.uncaptured_files.get(path)
            && UNCAPTURED_REASONS.contains(&entry.reason.as_str())
        {
            return Some(uncaptured_config(format!(
                "WESL manifest {path} was not captured ({})",
                entry.reason
            )));
        }
        let Some(text) = self.snapshot.files.get(path) else {
            return self
                .uncaptured_files
                .contains_key(path)
                .then(|| uncaptured_config(format!("WESL manifest {path} was not captured")));
        };
        let table = match text.parse::<toml::Table>() {
            Ok(table) => table,
            Err(error) => {
                let line = error.span().map(|span| {
                    let before = &text.as_bytes()[..span.start.min(text.len())];
                    let newlines = before.iter().filter(|byte| **byte == b'\n').count();
                    (newlines as u32 + 1, 0)
                });
                return Some(parse_error(line, error.message().to_owned()));
            }
        };
        let dir = dir_of(path);
        let Some(raw) = table.get("root") else {
            return Some(Root::Open(Some(join(&[dir, "shaders"]))));
        };
        let Some(raw) = raw
            .as_str()
            .filter(|root| !root.trim_matches(is_js_space).is_empty())
        else {
            return Some(parse_error(
                None,
                format!("{path} root must be a non-empty string"),
            ));
        };
        let normalized = normalize(raw);
        let joined = join(&[dir, &normalized]);
        Some(if escapes(&normalized) || escapes(&joined) {
            parse_error(None, format!("{path} root \"{raw}\" escapes snapshot"))
        } else {
            Root::Open(Some(joined))
        })
    }

    pub(super) fn resolve_root(&mut self, file_path: &str) -> Root {
        let mut dir = dir_of(file_path);
        loop {
            let path = if dir.is_empty() {
                "wesl.toml".to_owned()
            } else {
                format!("{dir}/wesl.toml")
            };
            let state = match self.manifests.get(&path) {
                Some(state) => state.clone(),
                None => {
                    let state = self.load_manifest(&path);
                    self.manifests.insert(path, state.clone());
                    state
                }
            };
            if let Some(state) = state {
                return state;
            }
            if dir.is_empty() {
                return Root::Open(None);
            }
            dir = dir_of(dir);
        }
    }

    pub(super) fn shader_path(&self, stem: &str, extension: &str) -> Option<&'a str> {
        self.shader_paths
            .get(&format!("{stem}{extension}"))
            .copied()
    }

    pub(super) fn contains_captured(&self, path: &str) -> bool {
        self.snapshot.files.contains_key(path)
    }

    pub(super) fn uncaptured_reason(&self, path: &str) -> Option<&str> {
        self.uncaptured_files
            .get(path)
            .map(|entry| entry.reason.as_str())
    }

    pub(super) fn uncaptured_dir_covering(&self, first: &str, full: &str) -> Option<&str> {
        let under = |dir: &str| {
            let prefix = format!("{dir}/");
            dir.is_empty()
                || [first, full]
                    .iter()
                    .any(|target| *target == dir || target.starts_with(prefix.as_str()))
        };
        self.uncaptured_dirs
            .iter()
            .find(|dir| under(dir))
            .map(String::as_str)
    }
}
