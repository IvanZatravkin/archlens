use std::path::Path;

use archlens_core::ReviewViewsData;
use archlens_evidence::ChangedFile;
use archlens_report::hunks::hunks_between;
use archlens_store::git::{git_top_level, renamed_paths};
use archlens_types::Snapshot;

use super::{git_error, git_prefix};

fn changed_file(
    path: &str,
    before: Option<&String>,
    after: Option<&String>,
    added: bool,
) -> ChangedFile {
    let mut change = ChangedFile {
        path: path.to_owned(),
        added: Vec::new(),
        deletion_points: Vec::new(),
        coarse: after.is_none() || (before.is_none() && !added),
    };
    if change.coarse {
        return change;
    }
    let diff = hunks_between(before.map(String::as_str), after.map(String::as_str));
    change.coarse = diff.coarse;
    for hunk in diff.hunks {
        if hunk.added.is_empty() {
            change.deletion_points.push(hunk.new[0]);
        } else {
            change.added.extend(hunk.added);
        }
    }
    change
}

pub(super) fn review_changes(data: &ReviewViewsData) -> Vec<ChangedFile> {
    let sources = &data.review.sources;
    data.artifacts
        .iter()
        .filter(|file| file.after.is_some() && file.status != "unchanged")
        .map(|file| {
            let old = file.previous_path.as_ref().unwrap_or(&file.path);
            let added = file.status == "added"
                && file.before.is_none()
                && file.previous_path.is_none()
                && file.presence_uncertain != Some(true)
                && data.inventory_complete;
            changed_file(
                &file.path,
                sources.base.get(old),
                sources.head.get(&file.path),
                added,
            )
        })
        .collect()
}

pub(super) fn cached_git_changes(
    repo: &Path,
    data: &ReviewViewsData,
) -> Result<Vec<ChangedFile>, String> {
    let prefix = git_prefix(repo)?;
    let renames = if prefix.is_empty() {
        std::collections::BTreeMap::new()
    } else {
        let root =
            git_top_level(repo).ok_or("Cannot locate the Git checkout for changed files.")?;
        let base_rev = data
            .review
            .base
            .revision
            .as_deref()
            .ok_or("Cached review is missing base revision.")?;
        let head_rev = data
            .review
            .head
            .revision
            .as_deref()
            .ok_or("Cached review is missing head revision.")?;
        renamed_paths(&root, base_rev, head_rev).map_err(git_error)?
    };
    let base_by_path: std::collections::HashMap<&str, _> = data
        .artifacts
        .iter()
        .filter_map(|file| {
            let before = file.before.as_ref()?;
            Some((
                file.previous_path.as_deref().unwrap_or(file.path.as_str()),
                before,
            ))
        })
        .collect();
    let sources = &data.review.sources;
    let mut changes: Vec<_> = data
        .artifacts
        .iter()
        .filter_map(|file| {
            let after = file.after.as_ref()?;
            let git_old = (!prefix.is_empty())
                .then(|| renames.get(&format!("{prefix}{}", file.path)))
                .flatten();
            if let Some(old_full) = git_old {
                let Some(old_rel) = old_full.strip_prefix(&prefix) else {
                    return Some(changed_file(
                        &file.path,
                        None,
                        sources.head.get(&file.path),
                        false,
                    ));
                };
                if base_by_path
                    .get(old_rel)
                    .is_some_and(|b| b.oid.is_some() && b.oid == after.oid)
                {
                    return None;
                }
                return Some(changed_file(
                    &file.path,
                    sources.base.get(old_rel),
                    sources.head.get(&file.path),
                    false,
                ));
            }
            if file.status == "unchanged"
                || file
                    .before
                    .as_ref()
                    .is_some_and(|b| b.oid.is_some() && b.oid == after.oid)
            {
                return None;
            }
            let old = file.previous_path.as_ref().unwrap_or(&file.path);
            let added = file.status == "added"
                && file.before.is_none()
                && file.previous_path.is_none()
                && file.presence_uncertain != Some(true)
                && data.inventory_complete;
            Some(changed_file(
                &file.path,
                sources.base.get(old),
                sources.head.get(&file.path),
                added,
            ))
        })
        .collect();
    changes.sort_by(|a, b| archlens_core::js::js_cmp(&a.path, &b.path));
    Ok(changes)
}

// @topic [git-revision-capture, line-diffing]
pub fn git_changes(
    repo: &Path,
    base: &Snapshot,
    head: &Snapshot,
) -> Result<Vec<ChangedFile>, String> {
    let prefix = git_prefix(repo)?;
    // Keep rename keys checkout-relative even when Git has diff.relative enabled.
    let root = if prefix.is_empty() {
        repo.to_path_buf()
    } else {
        git_top_level(repo).ok_or("Cannot locate the Git checkout for changed files.")?
    };
    let renames = renamed_paths(
        &root,
        base.revision.as_deref().expect("Git revision"),
        head.revision.as_deref().expect("Git revision"),
    )
    .map_err(git_error)?;
    let entries: std::collections::HashMap<_, _> =
        base.entries.iter().map(|e| (e.path.as_str(), e)).collect();
    let mut changes: Vec<_> = head
        .entries
        .iter()
        .filter_map(|entry| {
            let path = &entry.path;
            let old = if let Some(name) = renames.get(&format!("{prefix}{path}")) {
                // A rename into the captured subtree has no readable base here.
                name.strip_prefix(&prefix)
            } else {
                Some(path.as_str())
            };
            let before = old.and_then(|name| entries.get(name));
            if before.is_some_and(|b| b.oid == entry.oid) {
                return None;
            }
            let added = before.is_none() && old == Some(path.as_str());
            Some(changed_file(
                path,
                old.and_then(|name| base.files.get(name)),
                head.files.get(path),
                added,
            ))
        })
        .collect();
    changes.sort_by(|a, b| archlens_core::js::js_cmp(&a.path, &b.path));
    Ok(changes)
}
