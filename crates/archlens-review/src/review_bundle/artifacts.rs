use std::collections::{BTreeMap, BTreeSet};

use archlens_core::js::{js_cmp, locale_compare, utf16_len};
use archlens_core::model::{Analysis, Artifact, FileInfo, Location, SourceNode};
use archlens_engine::sha256_hex;
use archlens_engine::snapshot::{DEFAULT_GENERATED, DEFAULT_TESTS, matches_any_str};
use archlens_types::{CapturedEntry, Snapshot};

/// Metadata files get file identities, never invented call or behavior relationships.
pub(super) fn with_artifacts(mut analysis: Analysis, snapshot: &Snapshot) -> Analysis {
    let known: BTreeSet<String> = analysis.files.iter().map(|f| f.path.clone()).collect();
    for (file, text) in &snapshot.files {
        if known.contains(file) {
            continue;
        }
        let hash = sha256_hex(text);
        let lines = text.split('\n').count() as u32;
        let test = matches_any_str(file, DEFAULT_TESTS);
        let generated = matches_any_str(file, DEFAULT_GENERATED);
        analysis.files.push(FileInfo {
            path: file.clone(),
            hash: hash.clone(),
            semantic_hash: hash.clone(),
            lines,
            exports: Default::default(),
            test,
            generated,
        });
        analysis.nodes.push(SourceNode {
            id: format!("{file}#file"),
            file: file.clone(),
            name: file.rsplit('/').next().unwrap_or(file).to_owned(),
            qualified_name: file.clone(),
            kind: "file".into(),
            location: Location {
                file: file.clone(),
                line: 1,
                end_line: lines,
                column: 1,
                end_column: None,
                start: Some(0),
                end: Some(utf16_len(text) as u32),
            },
            fingerprint: hash,
            signature: String::new(),
            signature_evidence: None,
            exported: false,
            test,
            generated,
            owner_id: None,
            component: None,
            callable: None,
            type_only: None,
            package_name: None,
            import_resolution: None,
            import_candidates: None,
            external_packages: None,
        });
    }
    analysis
        .files
        .sort_by(|a, b| locale_compare(&a.path, &b.path));
    analysis.nodes.sort_by(|a, b| locale_compare(&a.id, &b.id));
    analysis.metrics.files = analysis.files.len();
    analysis.metrics.nodes = analysis.nodes.len();
    analysis
}

fn category(
    file: &str,
    before: Option<&CapturedEntry>,
    after: Option<&CapturedEntry>,
) -> &'static str {
    let binary = |e: Option<&CapturedEntry>| e.is_some_and(|e| e.availability == "binary");
    if binary(before) || binary(after) {
        return "binary";
    }
    let extension = file
        .rsplit_once('.')
        .map(|(_, extension)| extension.to_ascii_lowercase());
    match extension.as_deref() {
        Some(
            "ts" | "tsx" | "cts" | "ctsx" | "mts" | "mtsx" | "js" | "jsx" | "cjs" | "cjsx" | "mjs"
            | "mjsx",
        ) => "code",
        Some("md" | "markdown" | "mdx") => "markdown",
        Some("json" | "jsonc") => "json",
        _ => "text",
    }
}

pub(super) fn build_artifacts(
    base: &Snapshot,
    head: &Snapshot,
    renames: &BTreeMap<String, String>,
) -> Vec<Artifact> {
    let by_path = |s: &'_ Snapshot| -> BTreeMap<String, CapturedEntry> {
        s.entries
            .iter()
            .map(|e| (e.path.clone(), e.clone()))
            .collect()
    };
    let (before, after) = (by_path(base), by_path(head));
    let renamed_old: BTreeSet<&String> = renames.values().collect();
    let mut paths: Vec<&String> = before
        .keys()
        .chain(after.keys())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .filter(|p| !renamed_old.contains(p) || after.contains_key(*p))
        .collect();
    paths.sort_by(|a, b| js_cmp(a, b));
    paths
        .into_iter()
        .map(|path| {
            let old = renames.get(path).unwrap_or(path);
            let x = before.get(old);
            let y = after.get(path);
            let status = match (x, y) {
                (None, _) => "added",
                (_, None) => "removed",
                _ if old != path => "modified",
                (Some(x), Some(y)) => match (&x.oid, &y.oid) {
                    (Some(a), Some(b)) if !a.is_empty() && !b.is_empty() => {
                        if a == b && x.mode == y.mode {
                            "unchanged"
                        } else {
                            "modified"
                        }
                    }
                    _ => "unknown",
                },
            };
            Artifact {
                path: path.clone(),
                previous_path: (old != path).then(|| old.clone()),
                category: category(path, x, y).into(),
                status: status.into(),
                before: x.cloned(),
                after: y.cloned(),
                presence_uncertain: None,
                patch: None,
            }
        })
        .collect()
}
