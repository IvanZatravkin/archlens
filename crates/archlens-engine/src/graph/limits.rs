//! Snapshot limits and source selection for providers over the captured files.

use std::collections::{BTreeSet, HashSet};

use regex::Regex;
use serde_json::json;

use crate::snapshot::{EXCLUDED_DIRECTORIES, is_excluded_directory, utf16_cmp};
use archlens_types::EngineSnapshot;
use archlens_types::ts_types::{EngineEntity, EngineLimit, EngineLocation};

use archlens_types::graph::{ProviderOutput, SnapshotFacts};
use archlens_types::languages::{
    Collector, all_source_extensions, extension_of, language_registry,
};

// @topic glob-matching
pub fn excluded_directories() -> Vec<String> {
    EXCLUDED_DIRECTORIES.map(str::to_string).to_vec()
}

// @topic query-engine-evaluation
pub fn location(file: &str, line: u32, column: u32) -> EngineLocation {
    EngineLocation {
        file: file.into(),
        line,
        column,
        end_line: None,
        end_column: None,
    }
}

// @topic query-engine-evaluation
pub fn limit(provider: &str, kind: &str, detail: String) -> EngineLimit {
    EngineLimit {
        provider: provider.into(),
        kind: kind.into(),
        detail,
        location: None,
        relation: None,
        target_file: None,
        type_only: None,
        path_kind: None,
        ..EngineLimit::default()
    }
}

fn has_extension<'a>(path: &str, mut extensions: impl Iterator<Item = &'a str>) -> bool {
    let extension = extension_of(path);
    // Unlike `extname`, the manifest patterns also match a file that is only an extension.
    let tail = path.rsplit_once('.').map_or("", |(_, tail)| tail);
    extensions
        .any(|known| known.eq_ignore_ascii_case(extension) || known.eq_ignore_ascii_case(tail))
}

// @topic query-engine-evaluation
/// Existing files, captured or not, in JavaScript's string order.
pub fn listed_files(snapshot: &EngineSnapshot) -> Vec<&str> {
    let uncaptured = snapshot
        .uncaptured
        .iter()
        .filter(|entry| entry.kind == "file")
        .map(|entry| &entry.path);
    let mut files: Vec<&str> = snapshot
        .files
        .keys()
        .chain(snapshot.links.keys())
        .chain(uncaptured)
        .map(String::as_str)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    files.sort_by(|a, b| utf16_cmp(a, b));
    files
}

// @topic query-engine-evaluation
/// `snapshotLimits`: the uncaptured entries that hide something a reader may need.
pub fn snapshot_limits(
    snapshot: &EngineSnapshot,
) -> impl Iterator<Item = &archlens_types::UncapturedEntry> {
    let collected = || {
        language_registry()
            .iter()
            .filter(|entry| entry.collector != Collector::None)
            .flat_map(|entry| entry.extensions.iter().copied())
    };
    snapshot.uncaptured.iter().filter(move |entry| {
        entry.reason != "dependency-or-vcs-directory"
            && (entry.reason != "not-selected"
                || entry.kind == "directory"
                || entry.kind == "symlink"
                || has_extension(&entry.path, collected())
                || entry
                    .path
                    .rsplit('/')
                    .next()
                    .is_some_and(|name| name.eq_ignore_ascii_case("wesl.toml")))
    })
}

// @topic query-engine-evaluation
pub fn repository_file_id(file: &str) -> String {
    format!("repository:file:{file}")
}

// @topic query-engine-evaluation
/// What the store adds to the providers' outputs: a limit for every gap in the capture that could
/// hide code, and the files no module stands for.
pub fn snapshot_facts(snapshot: &EngineSnapshot, outputs: &[ProviderOutput]) -> SnapshotFacts {
    let uncaptured = snapshot_limits(snapshot)
        .filter(|entry| {
            entry.kind == "directory"
                || entry.kind == "symlink"
                || has_extension(&entry.path, all_source_extensions().into_iter())
        })
        .map(|entry| {
            let detail = format!(
                "{} was not captured ({}); its facts are missing",
                entry.path, entry.reason
            );
            EngineLimit {
                location: Some(location(&entry.path, 0, 0)),
                path_kind: Some(entry.kind.clone()),
                ..limit("", "uncaptured", detail)
            }
        })
        .collect();
    let modules: HashSet<&str> = outputs
        .iter()
        .flat_map(|output| &output.entities)
        .filter(|entity| entity.kind == "module")
        .map(|entity| entity.location.file.as_str())
        .collect();
    let repository_files = listed_files(snapshot)
        .into_iter()
        .filter(|file| !modules.contains(file))
        .map(|file| {
            let subkind = match extension_of(file) {
                "" => "file",
                extension => extension,
            };
            EngineEntity {
                id: repository_file_id(file),
                kind: "file".into(),
                subkind: Some(subkind.into()),
                provider: "repository".into(),
                name: Some(file.rsplit('/').next().unwrap_or(file).into()),
                qualified_name: Some(file.into()),
                exported: None,
                location: location(file, 1, 1),
                certainty: "syntax".into(),
                text: None,
                attrs: Some(json!({ "captured": snapshot.files.contains_key(file) })),
            }
        })
        .collect();
    SnapshotFacts {
        uncaptured,
        repository_files: Some(repository_files),
        // The report never installs dependency types.
        dependency_types_off: true,
    }
}

// @topic glob-matching
/// `universeOf`: every path a provider's globs cover, captured or not.
pub fn universe_of(snapshot: &EngineSnapshot, globs: &[String]) -> Vec<String> {
    // The provider globs are the registry's own, so they always compile.
    let patterns: Vec<Regex> = globs
        .iter()
        .filter_map(|glob| crate::source_glob(glob))
        .collect();
    let mut population = listed_files(snapshot);
    population.extend(snapshot_limits(snapshot).map(|entry| entry.path.as_str()));
    let mut universe: Vec<String> = population
        .into_iter()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .filter(|path| {
            patterns.iter().any(|p| p.is_match(path))
                && !is_excluded_directory(path, &EXCLUDED_DIRECTORIES)
        })
        .map(str::to_string)
        .collect();
    universe.sort_by(|a, b| utf16_cmp(a, b));
    universe
}

// @topic glob-matching
/// Captured files matching any glob outside the excluded directories.
pub fn captured_matching(snapshot: &EngineSnapshot, globs: &[String]) -> Vec<String> {
    let mut files = universe_of(snapshot, globs);
    files.retain(|file| snapshot.files.contains_key(file));
    files
}
