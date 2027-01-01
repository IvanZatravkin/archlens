//! Git history as evidence about files (arch-engine `engine/history-evidence`): the lines each
//! file new in the range gained and lost, followed back through renames to where it was added.

use std::collections::{BTreeSet, HashMap, HashSet};

use archlens_core::workspace::model::HistoryData;
use archlens_engine::graph::limits::{limit, listed_files};
use archlens_types::EngineSnapshot;
use archlens_types::graph::attach::{Family, JoinKey};
use archlens_types::graph::{LimitScope, ProviderOutput};
use archlens_types::{EngineEntity, EngineLimit};
use serde_json::json;

use super::{Source, check_chain, file_location, previous_paths};

const GIT_HISTORY: Family = Family {
    kind: "git-history-by-file",
    provider: "git-history",
    key: JoinKey::File,
    link_roles: &[],
};

pub(super) const NEEDS: super::Needs = super::Needs {
    history: true,
    changes: false,
    measurements: false,
    code: false,
    on_request: false,
};

pub(super) const SOURCE: Source = Source {
    families: &[GIT_HISTORY],
    collect: |capture| {
        capture
            .inputs
            .history
            .map(|(history, prefix)| history_evidence(history, prefix, capture.head))
            .transpose()
    },
};

/// Lines of one head file since it was added.
#[derive(Default)]
struct Totals {
    added: u64,
    removed: u64,
    after_added: u64,
    after_removed: u64,
    later_commits: u64,
    unknown: bool,
    introduced_at: Option<String>,
}

fn gap(detail: String, file: Option<&str>) -> EngineLimit {
    EngineLimit {
        location: file.map(|path| file_location(Some(path))),
        ..limit(GIT_HISTORY.provider, "not-collected", detail)
    }
}

/// Rows for the files of `head` that the history adds. `history` names paths from the top of the
/// checkout and `head` from the captured folder, which lies at `path_prefix` below the top: empty,
/// or ending in `/`.
fn history_evidence(
    history: &HistoryData,
    path_prefix: &str,
    head: &EngineSnapshot,
) -> Result<ProviderOutput, String> {
    check_chain(history)?;
    let mut output = ProviderOutput {
        provider: GIT_HISTORY.provider.into(),
        ..ProviderOutput::default()
    };
    if head.revision.is_some() && head.revision != history.head {
        let detail = "The history ends at another revision than the captured head.";
        output.limits.push(gap(detail.to_string(), None));
        return Ok(output);
    }
    output.limits.extend(
        history
            .limitations
            .iter()
            .flatten()
            .map(|detail| gap(detail.clone(), None)),
    );
    let paths: BTreeSet<&str> = listed_files(head).into_iter().collect();
    // Path at the commit being read, to the captured path it became.
    let mut live: HashMap<String, &str> = paths
        .iter()
        .map(|path| (format!("{path_prefix}{path}"), *path))
        .collect();
    let mut totals: HashMap<&str, Totals> = HashMap::new();
    for event in history.events.iter().rev() {
        let keys = previous_paths(&mut live, &event.files);
        let mut later_keys = HashSet::new();
        for (file, key) in event.files.iter().zip(keys) {
            let Some(key) = key else {
                continue;
            };
            let total = totals.entry(key).or_default();
            let is_added = file.status == "added";
            if !is_added && later_keys.insert(key) {
                total.later_commits += 1;
            }
            let counted = file.added.flatten().zip(file.removed.flatten());
            match counted.and_then(|(added, removed)| {
                let after_added = if is_added {
                    total.after_added
                } else {
                    total.after_added.checked_add(added)?
                };
                let after_removed = if is_added {
                    total.after_removed
                } else {
                    total.after_removed.checked_add(removed)?
                };
                Some((
                    total.added.checked_add(added)?,
                    total.removed.checked_add(removed)?,
                    after_added,
                    after_removed,
                ))
            }) {
                Some((added, removed, after_added, after_removed)) => {
                    (total.added, total.removed) = (added, removed);
                    (total.after_added, total.after_removed) = (after_added, after_removed);
                }
                None => total.unknown = true,
            }
            if is_added {
                total.introduced_at.clone_from(&event.id);
            }
        }
    }
    for path in paths {
        let Some(total) = totals.get(path) else {
            continue;
        };
        let Some(introduced_at) = &total.introduced_at else {
            continue;
        };
        let churn = total.added.checked_add(total.removed);
        let Some(churn) = churn.filter(|_| !total.unknown) else {
            let detail = format!(
                "Churn for {path} is unknown because Git line counts are missing or binary."
            );
            let scope = LimitScope {
                families: vec![GIT_HISTORY.kind.into()],
                subjects: None,
                paths: Some(vec![path.into()]),
            };
            output.limit_scopes.insert(output.limits.len(), scope);
            output.limits.push(gap(detail, Some(path)));
            continue;
        };
        let churn_after_add = total.after_added + total.after_removed;
        output.entities.push(EngineEntity {
            id: format!("git-history:file:{path}"),
            kind: "extension".into(),
            subkind: Some(GIT_HISTORY.kind.into()),
            provider: GIT_HISTORY.provider.into(),
            name: Some(path.into()),
            qualified_name: None,
            exported: None,
            location: file_location(Some(path)),
            certainty: "syntax".into(),
            text: None,
            attrs: Some(json!({
                "joinKey": path,
                "churn": churn,
                "addedLines": total.added,
                "deletedLines": total.removed,
                "churnAfterAddLines": churn_after_add,
                "laterCommitCount": total.later_commits,
                "introducedAt": introduced_at,
            })),
        });
    }
    output.collected.insert(GIT_HISTORY.kind.into());
    Ok(output)
}

#[cfg(test)]
mod tests;
