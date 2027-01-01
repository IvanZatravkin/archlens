use std::collections::HashSet;

use crate::rust::DiscoveredGraph;
use crate::rust::cargo::{dir_of, is_manifest, parse_manifest, posix_join};
use archlens_types::EngineSnapshot;

use super::ModuleLimit;

pub(super) fn orphan_limits(
    snapshot: &EngineSnapshot,
    discovered: &DiscoveredGraph,
    limits: &mut Vec<ModuleLimit>,
) {
    let manifests: HashSet<&str> = snapshot
        .files
        .keys()
        .chain(
            snapshot
                .uncaptured
                .iter()
                .filter(|entry| entry.kind != "directory")
                .map(|entry| &entry.path),
        )
        .map(String::as_str)
        .filter(|file| is_manifest(file))
        .collect();
    for file in &discovered.orphans {
        let owner = std::iter::successors(Some(dir_of(file)), |dir| {
            (!dir.is_empty()).then(|| dir_of(dir))
        })
        .map(|dir| posix_join(dir, "Cargo.toml"))
        .find(|manifest| manifests.contains(manifest.as_str()));
        let unreadable = owner
            .filter(|manifest| {
                !snapshot
                    .files
                    .get(manifest)
                    .is_some_and(|text| parse_manifest(manifest, text, &mut Vec::new()).is_some())
            })
            .map(|manifest| format!("; {manifest} would own it but could not be read"))
            .unwrap_or_default();
        limits.push(ModuleLimit::Module {
            file: file.clone(),
            detail: diagnostic(
                &format!("Rust source {file} is not reachable from any crate root."),
                "Without a `mod` path from lib.rs, main.rs or a tests/bin/bench/example file, its `crate::` and `super::` paths cannot be resolved.",
                "Declare the module with `mod` from a reachable module, or exclude it from capture.",
            ),
            target: None,
        });
        limits.push(ModuleLimit::Path {
            file: file.clone(),
            detail: format!(
                "Rust module path for {file} is unknown because no captured crate root reaches it{unreadable}."
            ),
            target: None,
        });
    }
}

fn diagnostic(what: &str, why: &str, how: &str) -> String {
    format!("WHAT: {what}\nWHY: {why}\nHOW: {how}")
}
