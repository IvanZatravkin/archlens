use std::collections::BTreeMap;

use rustc_hash::FxHashSet;

use crate::rust::DiscoveredGraph;
use crate::rust::types::RustTreeRoot;
use archlens_types::rust::RustTreeLimit;

pub(super) struct TreeLimits<'a> {
    files: &'a BTreeMap<String, String>,
    inventory: FxHashSet<&'a str>,
    limits: Vec<RustTreeLimit>,
    seen: FxHashSet<(String, Option<u32>, String, String)>,
}

impl<'a> TreeLimits<'a> {
    pub(super) fn new(
        files: &'a BTreeMap<String, String>,
        inventory: &'a [String],
        roots: &[RustTreeRoot],
        discovered: &DiscoveredGraph,
    ) -> Self {
        let mut result = Self {
            files,
            inventory: inventory
                .iter()
                .map(String::as_str)
                .chain(files.keys().map(String::as_str))
                .collect(),
            limits: Vec::new(),
            seen: FxHashSet::default(),
        };
        result.seed(roots, discovered);
        result
    }

    fn seed(&mut self, roots: &[RustTreeRoot], discovered: &DiscoveredGraph) {
        for root in roots {
            if !self.files.contains_key(&root.file) {
                let uncaptured = self.inventory.contains(root.file.as_str());
                self.add(
                    root.file.clone(),
                    None,
                    if uncaptured {
                        "rust-uncaptured"
                    } else {
                        "module-missing"
                    },
                    if uncaptured {
                        "Rust target source text was not captured".to_string()
                    } else {
                        format!(
                            "Rust target root {} is missing from the source inventory",
                            root.file
                        )
                    },
                );
            }
        }
        for file in &discovered.parse_failures {
            self.add(
                file.clone(),
                None,
                "rust-parse-error",
                format!("Rust source {file} did not parse cleanly."),
            );
        }
        for file in &discovered.orphans {
            self.add(
                file.clone(),
                None,
                "unreachable-file",
                format!(
                    "WHAT: Rust source {file} is not reachable from any crate root.\nWHY: Without a `mod` path from lib.rs, main.rs or a tests/bin/bench/example file, its `crate::` and `super::` paths cannot be resolved.\nHOW: Declare the module with `mod` from a reachable module, or exclude it from capture."
                ),
            );
        }
    }

    pub(super) fn in_inventory(&self, path: &str) -> bool {
        self.inventory.contains(path)
    }

    pub(super) fn contains_file(&self, path: &str) -> bool {
        self.files.contains_key(path)
    }

    pub(super) fn add(&mut self, file: String, line: Option<u32>, kind: &str, detail: String) {
        let key = (file.clone(), line, kind.to_string(), detail.clone());
        if self.seen.insert(key) {
            self.limits.push(RustTreeLimit {
                kind: kind.to_string(),
                file,
                line,
                detail,
            });
        }
    }

    pub(super) fn record_missing_target(
        &mut self,
        module_file: &str,
        candidates: &[String],
        line: u32,
        has_cfg: bool,
        detail_base: &str,
    ) {
        let uncaptured = candidates
            .iter()
            .filter(|candidate| {
                self.inventory.contains(candidate.as_str()) && !self.files.contains_key(*candidate)
            })
            .cloned()
            .collect::<Vec<_>>();
        if uncaptured.is_empty() {
            if !has_cfg {
                self.add(
                    module_file.to_string(),
                    Some(line),
                    "module-missing",
                    format!(
                        "{detail_base} has no source file ({})",
                        candidates.join(" or ")
                    ),
                );
            }
        } else {
            for candidate in uncaptured {
                self.add(
                    candidate,
                    Some(line),
                    "rust-uncaptured",
                    "Rust module source text was not captured".to_string(),
                );
            }
        }
    }

    pub(super) fn into_vec(self) -> Vec<RustTreeLimit> {
        self.limits
    }
}
