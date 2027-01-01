use std::collections::{BTreeMap, HashMap, HashSet};

use archlens_types::{CapturedEntry, Config, EngineSnapshot, Snapshot, UncapturedEntry};
use sha2::{Digest, Sha256};

use super::selection::{path_excluded, path_selected};
use super::{js_cmp, js_locale_cmp};

fn is_dep_or_vcs(file: &str) -> bool {
    file.split('/').any(|s| s == ".git" || s == "node_modules")
}

fn uncaptured_for_excluded(file: &str) -> UncapturedEntry {
    let dep = is_dep_or_vcs(file);
    UncapturedEntry {
        path: file.to_string(),
        kind: if dep { "directory" } else { "file" }.to_string(),
        reason: if dep {
            "dependency-or-vcs-directory"
        } else {
            "not-selected"
        }
        .to_string(),
    }
}

fn uncaptured_from_entry(entry: &CapturedEntry) -> UncapturedEntry {
    if entry.availability == "submodule" || entry.mode.as_deref() == Some("160000") {
        return UncapturedEntry {
            path: entry.path.clone(),
            kind: "directory".to_string(),
            reason: "nested-repository".to_string(),
        };
    }
    if entry.availability == "symlink" || entry.mode.as_deref() == Some("120000") {
        return UncapturedEntry {
            path: entry.path.clone(),
            kind: "symlink".to_string(),
            reason: "symlink-not-followed".to_string(),
        };
    }
    if entry.availability == "oversize" {
        return UncapturedEntry {
            path: entry.path.clone(),
            kind: "file".to_string(),
            reason: "too-large".to_string(),
        };
    }
    if entry.availability == "excluded" {
        return uncaptured_for_excluded(&entry.path);
    }
    UncapturedEntry {
        path: entry.path.clone(),
        kind: "file".to_string(),
        reason: "not-selected".to_string(),
    }
}

// @topic [git-revision-capture, sha256-hashing]
pub fn to_engine_snapshot(snapshot: &Snapshot, config: &Config) -> EngineSnapshot {
    let entries_by_path: HashMap<&str, &CapturedEntry> = snapshot
        .entries
        .iter()
        .map(|e| (e.path.as_str(), e))
        .collect();

    let mut files = BTreeMap::new();
    let mut uncaptured = Vec::new();
    let mut seen = HashSet::new();

    for (path, text) in &snapshot.files {
        seen.insert(path.clone());
        if !path_selected(path, config) {
            if let Some(entry) = entries_by_path.get(path.as_str())
                && entry.availability != "embedded"
            {
                uncaptured.push(uncaptured_from_entry(entry));
            } else {
                uncaptured.push(uncaptured_for_excluded(path));
            }
            continue;
        }
        files.insert(path.clone(), text.clone());
    }

    for entry in &snapshot.entries {
        if seen.insert(entry.path.clone()) {
            uncaptured.push(uncaptured_from_entry(entry));
        }
    }

    if let Some(ref inv) = snapshot.inventory {
        for p in inv {
            if seen.insert(p.clone()) {
                uncaptured.push(uncaptured_for_excluded(p));
            }
        }
    }

    let mut links = BTreeMap::new();
    for (k, v) in &snapshot.links {
        if !path_excluded(k, config) {
            links.insert(k.clone(), v.clone());
        }
    }

    let mut dir_set: std::collections::BTreeSet<String> = snapshot
        .directories
        .iter()
        .filter(|d| !path_excluded(d, config) && !path_excluded(&format!("{d}/"), config))
        .cloned()
        .collect();
    for p in files.keys().chain(links.keys()) {
        let mut parent = p.rsplit_once('/').map(|(dir, _)| dir);
        while let Some(dir) = parent {
            if !dir.is_empty() {
                dir_set.insert(dir.to_string());
            }
            parent = dir.rsplit_once('/').map(|(next, _)| next);
        }
    }
    let mut directories: Vec<String> = dir_set.into_iter().collect();
    directories.sort_by(|a, b| js_cmp(a, b));

    uncaptured.sort_by(|a, b| {
        js_locale_cmp(&a.path, &b.path).then_with(|| js_locale_cmp(&a.kind, &b.kind))
    });

    let inventory = snapshot
        .inventory
        .clone()
        .unwrap_or_else(|| snapshot.files.keys().cloned().collect());

    // Mirror arch-engine/dist/cjs/snapshot/snapshot.js:fingerprintOf ("f", "l", "d", "u" with \0 delimiters),
    // which sorts `files`, `links`, and `uncaptured` using default `String.prototype.localeCompare`.
    let mut file_entries: Vec<(&str, &str)> = files
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    file_entries.sort_by(|a, b| js_locale_cmp(a.0, b.0));
    let mut link_entries: Vec<(&str, &str)> = links
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    link_entries.sort_by(|a, b| js_locale_cmp(a.0, b.0));
    let mut uncaptured_refs: Vec<&UncapturedEntry> = uncaptured.iter().collect();
    uncaptured_refs.sort_by(|a, b| js_locale_cmp(&a.path, &b.path));

    let mut h = Sha256::new();
    for (k, v) in file_entries {
        h.update(b"f\0");
        h.update(k.as_bytes());
        h.update(b"\0");
        h.update(v.as_bytes());
        h.update(b"\0");
    }
    for (k, v) in link_entries {
        h.update(b"l\0");
        h.update(k.as_bytes());
        h.update(b"\0");
        h.update(v.as_bytes());
        h.update(b"\0");
    }
    for d in &directories {
        h.update(b"d\0");
        h.update(d.as_bytes());
        h.update(b"\0");
    }
    for u in uncaptured_refs {
        h.update(b"u\0");
        h.update(u.path.as_bytes());
        h.update(b"\0");
        h.update(u.kind.as_bytes());
        h.update(b"\0");
        h.update(u.reason.as_bytes());
        h.update(b"\0");
    }
    let fingerprint: String = h.finalize().iter().map(|b| format!("{b:02x}")).collect();

    EngineSnapshot {
        label: if snapshot.label.is_empty() {
            "snapshot".to_string()
        } else {
            snapshot.label.clone()
        },
        revision: snapshot.revision.clone(),
        files,
        links,
        directories,
        uncaptured,
        inventory,
        fingerprint,
    }
}
