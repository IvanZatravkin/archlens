//! Git file activity and commit rows from the shared host-collected commit series.

mod time;

use std::collections::{BTreeMap, HashSet};

use archlens_engine::graph::limits::limit;
use archlens_types::graph::attach::{Family, JoinKey};
use archlens_types::graph::{LimitScope, ProviderOutput};
use archlens_types::{EngineEntity, EngineLimit};
use serde_json::{Map, json};

use crate::{
    ActivityCommit, ActivityDelta, Capture, Needs, Source, activity_identities, commit_entity_id,
    file_location,
};
use time::cmp_dates;

const MAX_EVIDENCE: usize = 10;

const FILE_ACTIVITY: Family = Family {
    kind: "git-file-activity",
    provider: "git-activity",
    key: JoinKey::File,
    link_roles: &[],
};

const COMMIT: Family = Family {
    kind: "git-commit",
    provider: "git-activity",
    key: JoinKey::EntityId,
    link_roles: &[],
};

pub(super) const NEEDS: Needs = Needs {
    history: false,
    changes: false,
    measurements: false,
    code: false,
    on_request: true,
};

pub(super) const SOURCE: Source = Source {
    families: &[FILE_ACTIVITY, COMMIT],
    collect,
};

fn non_empty(path: Option<&str>) -> Option<&str> {
    path.filter(|p| !p.is_empty())
}

#[derive(Default)]
struct FileStats<'a> {
    commits: u64,
    path_commits: u64,
    added: u64,
    deleted: u64,
    counts_unknown: bool,
    saw_binary: bool,
    first: Option<&'a str>,
    last: Option<&'a str>,
    last_ci: Option<usize>,
    last_path_ci: Option<usize>,
    evidence: Vec<usize>,
}

impl<'a> FileStats<'a> {
    fn record(&mut self, ci: usize, commit: &'a ActivityCommit, delta: &ActivityDelta, path: &str) {
        if self.last_ci != Some(ci) {
            self.last_ci = Some(ci);
            self.commits += 1;
            self.evidence.push(ci);
            if !commit.commit_date.is_empty() {
                let d = commit.commit_date.as_str();
                if self.first.is_none_or(|c| cmp_dates(d, c).is_lt()) {
                    self.first = Some(d);
                }
                if self.last.is_none_or(|c| cmp_dates(d, c).is_gt()) {
                    self.last = Some(d);
                }
            }
        }
        if non_empty(delta.new_path.as_deref()) == Some(path) && self.last_path_ci != Some(ci) {
            self.last_path_ci = Some(ci);
            self.path_commits += 1;
        }
        if delta.binary {
            self.saw_binary = true;
            self.counts_unknown = true;
            return;
        }
        match delta
            .added
            .zip(delta.deleted)
            .and_then(|(a, d)| Some((self.added.checked_add(a)?, self.deleted.checked_add(d)?)))
        {
            Some((a, d)) => (self.added, self.deleted) = (a, d),
            None => self.counts_unknown = true,
        }
    }
}

fn push_gap(output: &mut ProviderOutput, family: Family, path: Option<&str>, detail: String) {
    output.limit_scopes.insert(
        output.limits.len(),
        LimitScope {
            families: vec![family.kind.into()],
            subjects: None,
            paths: path.map(|p| vec![p.into()]),
        },
    );
    output.limits.push(EngineLimit {
        location: path.map(|p| file_location(Some(p))),
        ..limit(family.provider, "not-collected", detail)
    });
}

fn entity(
    family: Family,
    id: String,
    name: String,
    path: Option<&str>,
    attrs: serde_json::Value,
) -> EngineEntity {
    EngineEntity {
        id,
        kind: "extension".into(),
        subkind: Some(family.kind.into()),
        provider: family.provider.into(),
        name: Some(name),
        qualified_name: None,
        exported: None,
        location: file_location(path),
        certainty: "syntax".into(),
        text: None,
        attrs: Some(attrs),
    }
}

fn file_entity(path: &str, mut stats: FileStats<'_>, commits: &[ActivityCommit]) -> EngineEntity {
    stats.evidence.sort_by(|&a, &b| {
        cmp_dates(&commits[b].commit_date, &commits[a].commit_date).then(b.cmp(&a))
    });
    stats.evidence.truncate(MAX_EVIDENCE);
    let evidence: Vec<_> = stats
        .evidence
        .into_iter()
        .map(|ci| {
            let c = &commits[ci];
            json!({"id": c.id, "title": c.title, "authorDate": c.author_date, "commitDate": c.commit_date})
        })
        .collect();
    let mut attrs = Map::from_iter([
        ("joinKey".into(), json!(path)),
        ("commits".into(), json!(stats.commits)),
        ("pathCommits".into(), json!(stats.path_commits)),
        ("evidence".into(), json!(evidence)),
    ]);
    if !stats.counts_unknown {
        attrs.insert("added".into(), json!(stats.added));
        attrs.insert("deleted".into(), json!(stats.deleted));
    }
    if let Some(first) = stats.first {
        attrs.insert("firstChange".into(), json!(first));
    }
    if let Some(last) = stats.last {
        attrs.insert("lastChange".into(), json!(last));
    }
    entity(
        FILE_ACTIVITY,
        format!("{}:{path}", FILE_ACTIVITY.kind),
        path.into(),
        Some(path),
        serde_json::Value::Object(attrs),
    )
}

fn collect(capture: &Capture<'_>) -> Result<Option<ProviderOutput>, String> {
    let Some(commits) = capture.inputs.extra.and_then(|e| e.activity) else {
        return Ok(None);
    };
    let mut output = ProviderOutput {
        provider: FILE_ACTIVITY.provider.into(),
        ..ProviderOutput::default()
    };
    output.collected.insert(FILE_ACTIVITY.kind.into());
    output.collected.insert(COMMIT.kind.into());
    let resolved = activity_identities(capture.head, commits);
    let mut by_file: BTreeMap<String, FileStats<'_>> = BTreeMap::new();
    let mut seen = HashSet::with_capacity(commits.len());
    for (ci, c) in commits.iter().enumerate() {
        if c.is_lineage_only() {
            continue;
        }
        if !seen.insert(c.id.as_str()) {
            let msg = format!("Duplicate commit id {} skipped in git-commit rows.", c.id);
            push_gap(&mut output, COMMIT, None, msg);
            continue;
        }
        let attrs =
            json!({"title": c.title, "authorDate": c.author_date, "commitDate": c.commit_date});
        output.entities.push(entity(
            COMMIT,
            commit_entity_id(&c.id),
            c.id.clone(),
            None,
            attrs,
        ));
        for (di, delta) in c.files.iter().enumerate() {
            if let Some(path) = &resolved[ci][di] {
                by_file
                    .entry(path.clone())
                    .or_default()
                    .record(ci, c, delta, path);
            }
        }
    }
    for (path, stats) in by_file {
        if stats.counts_unknown {
            let why = if stats.saw_binary {
                "binary"
            } else {
                "missing"
            };
            push_gap(
                &mut output,
                FILE_ACTIVITY,
                Some(&path),
                format!("Line counts for {path} are unknown because a commit delta is {why}."),
            );
        }
        output.entities.push(file_entity(&path, stats, commits));
    }
    Ok(Some(output))
}

#[cfg(test)]
mod tests;
