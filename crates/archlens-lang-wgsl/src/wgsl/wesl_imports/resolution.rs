use std::collections::HashSet;

use archlens_types::EngineSnapshot;
use archlens_types::graph::{WgslImportFact, WgslImportResolution, WgslWeslLimit};

use super::imports::{Item, Use, scan_imports};
use super::lexer::Leaf;
use super::manifest::{self, ManifestIndex, Root};

pub(crate) struct WeslContext<'a> {
    manifest: ManifestIndex<'a>,
}

enum Resolution {
    Local(String),
    Uncaptured(String),
    Unresolved,
}

struct SearchRoot<'a> {
    base: &'a str,
    parent_floor: Option<&'a str>,
}

impl<'a> WeslContext<'a> {
    pub(crate) fn new(snapshot: &'a EngineSnapshot) -> Self {
        Self {
            manifest: ManifestIndex::new(snapshot),
        }
    }

    pub(crate) fn resolve(
        &mut self,
        file_path: &str,
        source: &str,
    ) -> (Vec<WgslImportFact>, Vec<WgslWeslLimit>) {
        let (scanned, uses) = scan_imports(source);
        let root = self.manifest.resolve_root(file_path);
        let mut imports = Vec::new();
        let mut limits = Vec::new();
        if let Root::Limited {
            uncaptured_config,
            limit,
        } = &root
            && (!uncaptured_config
                || file_path.to_ascii_lowercase().ends_with(".wesl")
                || scanned.iter().any(|item| {
                    matches!(item, Item::Leaf { leaf, .. } if leaf.segments().first() == Some(&"package"))
                }))
        {
            limits.push(limit.clone());
        }
        for item in &scanned {
            let (leaf, statement) = match item {
                Item::Malformed {
                    statement: (line, column),
                    end,
                    specifier,
                    detail,
                } => {
                    limits.push(manifest::limit(
                        file_path,
                        Some((*line, *column)),
                        "parse-error",
                        manifest::BOTH,
                        detail.clone(),
                    ));
                    imports.push(WgslImportFact {
                        file_path: file_path.to_owned(),
                        line: *line,
                        column: *column,
                        end_line: end.0,
                        end_column: end.1,
                        statement_line: *line,
                        statement_column: *column,
                        specifier: specifier.clone(),
                        target_path: String::new(),
                        resolution: WgslImportResolution::Unparsed,
                        target_file: None,
                        detail: Some(detail.clone()),
                    });
                    continue;
                }
                Item::Leaf { leaf, statement } => (leaf, *statement),
            };
            let target_path = leaf.segments().join("::");
            let specifier = leaf.alias().map_or_else(
                || target_path.clone(),
                |alias| format!("{target_path} as {alias}"),
            );
            let item_use = uses.get(leaf.local_name()) == Some(&Use::Item);
            let resolution = self.resolve_leaf(file_path, leaf, item_use, &root, &mut limits);
            let (resolution, target_file) = match resolution {
                Resolution::Local(file) => (WgslImportResolution::Local, Some(file)),
                Resolution::Uncaptured(file) => (WgslImportResolution::Uncaptured, Some(file)),
                Resolution::Unresolved => (WgslImportResolution::Unresolved, None),
            };
            imports.push(WgslImportFact {
                file_path: file_path.to_owned(),
                line: leaf.line(),
                column: leaf.column(),
                end_line: leaf.end_line(),
                end_column: leaf.end_column(),
                statement_line: statement.0,
                statement_column: statement.1,
                specifier,
                target_path,
                resolution,
                target_file,
                detail: None,
            });
        }
        (imports, limits)
    }

    fn resolve_leaf(
        &self,
        file_path: &str,
        leaf: &Leaf<'_>,
        item_use: bool,
        root: &Root,
        limits: &mut Vec<WgslWeslLimit>,
    ) -> Resolution {
        let at = (leaf.line(), leaf.column());
        let segments = leaf.segments();
        match segments.first().copied().unwrap_or_default() {
            "package" => match root {
                Root::Limited { .. } => Resolution::Unresolved,
                Root::Open(None) => unresolved(
                    file_path,
                    at,
                    "WESL package:: import has no configured package root",
                    limits,
                ),
                Root::Open(Some(root)) => self.resolve_from(
                    file_path,
                    at,
                    SearchRoot {
                        base: root,
                        parent_floor: None,
                    },
                    &segments[1..],
                    item_use,
                    limits,
                ),
            },
            "super" => {
                let supers = segments
                    .iter()
                    .take_while(|segment| **segment == "super")
                    .count();
                let min_dir = match root {
                    Root::Open(Some(root))
                        if root.is_empty() || file_path.starts_with(&format!("{root}/")) =>
                    {
                        root.as_str()
                    }
                    _ => "",
                };
                let mut dir = manifest::dir_of(file_path);
                for _ in 1..supers {
                    if dir == min_dir || dir.is_empty() {
                        return unresolved(
                            file_path,
                            at,
                            "WESL super:: import escapes package root",
                            limits,
                        );
                    }
                    dir = manifest::dir_of(dir);
                }
                self.resolve_from(
                    file_path,
                    at,
                    SearchRoot {
                        base: dir,
                        parent_floor: Some(min_dir),
                    },
                    &segments[supers..],
                    item_use,
                    limits,
                )
            }
            "self" => {
                let lower = file_path.to_ascii_lowercase();
                let stem = if lower.ends_with(".wesl") || lower.ends_with(".wgsl") {
                    &file_path[..file_path.len() - 5]
                } else {
                    file_path
                };
                if segments.len() == 1 {
                    Resolution::Local(file_path.to_owned())
                } else {
                    self.resolve_from(
                        file_path,
                        at,
                        SearchRoot {
                            base: stem,
                            parent_floor: None,
                        },
                        &segments[1..],
                        item_use,
                        limits,
                    )
                }
            }
            head => unresolved(
                file_path,
                at,
                &format!("External WESL package \"{head}\" is not resolved locally"),
                limits,
            ),
        }
    }

    /// `parent_floor` is the directory above which the parent module is not tried; `None` never
    /// tries it.
    fn resolve_from(
        &self,
        file_path: &str,
        at: (u32, u32),
        search_root: SearchRoot<'_>,
        rest: &[&str],
        item_use: bool,
        limits: &mut Vec<WgslWeslLimit>,
    ) -> Resolution {
        let SearchRoot { base, parent_floor } = search_root;
        let targets = match rest.split_last() {
            Some((&"*", head)) => head,
            _ => rest,
        };
        let joined = |count: usize| {
            let mut parts = vec![base];
            parts.extend_from_slice(&targets[..count]);
            manifest::join(&parts)
        };
        let mut stems: Vec<String> = (1..=targets.len()).rev().map(joined).collect();
        if parent_floor.is_some_and(|floor| !rest.is_empty() && base != floor && !base.is_empty()) {
            stems.push(base.to_owned());
        }
        // Only a direct use names an item in the parent; other imports keep the full module path.
        if item_use && stems.len() > 1 {
            stems.swap(0, 1);
        }
        let mut seen = HashSet::new();
        for stem in stems.iter().filter(|stem| seen.insert(*stem)) {
            for extension in [".wesl", ".wgsl"] {
                let Some(candidate) = self.manifest.shader_path(stem, extension) else {
                    continue;
                };
                if self.manifest.contains_captured(candidate) {
                    return Resolution::Local(candidate.to_owned());
                }
                let reason = self
                    .manifest
                    .uncaptured_reason(candidate)
                    .unwrap_or("not-captured");
                let mut hidden = manifest::limit(
                    file_path,
                    Some(at),
                    "uncaptured",
                    &["imports"],
                    format!("WESL import target {candidate} was not captured ({reason})"),
                );
                hidden.target_file = Some(candidate.to_owned());
                limits.push(hidden);
                return Resolution::Uncaptured(candidate.to_owned());
            }
        }
        let first = if targets.is_empty() {
            base.to_owned()
        } else {
            joined(1)
        };
        let full = joined(targets.len());
        if let Some(dir) = self.manifest.uncaptured_dir_covering(&first, &full) {
            let shown = if dir.is_empty() { "." } else { dir };
            limits.push(manifest::limit(
                file_path,
                Some(at),
                "uncaptured",
                &["imports"],
                format!("WESL import target under {shown} was not captured"),
            ));
            return Resolution::Unresolved;
        }
        unresolved(
            file_path,
            at,
            "WESL import target could not be resolved in snapshot",
            limits,
        )
    }
}

fn unresolved(
    file_path: &str,
    at: (u32, u32),
    detail: &str,
    limits: &mut Vec<WgslWeslLimit>,
) -> Resolution {
    for (kind, families) in [
        ("unresolved-import", manifest::BOTH),
        ("not-collected", &["imports"][..]),
    ] {
        limits.push(manifest::limit(
            file_path,
            Some(at),
            kind,
            families,
            detail.to_owned(),
        ));
    }
    Resolution::Unresolved
}
