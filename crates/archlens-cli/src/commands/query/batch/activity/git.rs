//! Read-only Git activity collection for activity, co-change pairs, and commit tables.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use archlens_evidence::{ActivityCommit, ActivityDelta, HistoryMode};
use archlens_store::git::{git_prefix, resolve_revision, run_readonly_git};

const LOG_FORMAT: &str = "--format=%x1e%H%x00%P%x00%aI%x00%cI%x00%s%x00";

struct RawEntry {
    old_path: Option<String>,
    new_path: Option<String>,
    numstat_key: (Option<String>, String),
}

struct NumStat {
    added: Option<u64>,
    deleted: Option<u64>,
    binary: bool,
}

/// Collects the commit series for `base..head` oldest first without per-file Git calls.
/// Paths are mapped relative to `repo`; paths outside `repo` keep a `../` prefix so
/// cross-boundary renames survive without colliding with `repo`-relative files.
pub(super) fn collect_activity(
    repo: &Path,
    base: &str,
    head: &str,
    limit: u32,
    mode: HistoryMode,
) -> Result<Vec<ActivityCommit>, String> {
    if !(1..=10_000).contains(&limit) {
        return Err(format!("historyLimit must be 1 to 10000, got {limit}."));
    }
    let base_sha = resolve_revision(repo, base).map_err(|error| error.to_string())?;
    let head_sha = resolve_revision(repo, head).map_err(|error| error.to_string())?;
    if base_sha == head_sha {
        return Ok(Vec::new());
    }
    let prefix = git_prefix(repo).map_err(|error| error.to_string())?;
    let range = format!("{base_sha}..{head_sha}");
    let args = activity_log_args(mode, &range);
    let raw = run_readonly_git(repo, &args, None).map_err(|error| error.to_string())?;
    let mut commits = parse_activity_log(&raw, matches!(mode, HistoryMode::Direct), &prefix)?;
    let measured = commits.iter().filter(|c| !c.is_lineage_only()).count();
    if measured > limit as usize {
        let mode_label = match mode {
            HistoryMode::Landings => "landings",
            HistoryMode::Direct => "direct",
        };
        return Err(format!(
            "Git activity for {base_sha}..{head_sha} ({mode_label}) exceeds historyLimit {limit} (more than {limit} commits). Choose a smaller range or raise historyLimit."
        ));
    }
    if matches!(mode, HistoryMode::Direct) {
        commits = expand_direct_merges(commits, |parent, merge| {
            collect_merge_parent_deltas(repo, parent, merge, &prefix)
        })?;
    }
    commits.reverse();
    Ok(commits)
}

fn activity_log_args(mode: HistoryMode, range: &str) -> Vec<&str> {
    let mut args = vec![
        "log",
        "--no-ext-diff",
        "--no-textconv",
        "--no-relative",
        "--no-show-signature",
        "--no-color",
        "-M",
        "--root",
    ];
    match mode {
        HistoryMode::Landings => {
            args.push("--first-parent");
            args.push("--diff-merges=first-parent");
        }
        HistoryMode::Direct => {
            args.push("--no-diff-merges");
        }
    }
    args.extend(["--raw", "--numstat", "-z", LOG_FORMAT, range, "--"]);
    args
}

fn collect_merge_parent_deltas(
    repo: &Path,
    parent: &str,
    merge: &str,
    prefix: &str,
) -> Result<Vec<ActivityDelta>, String> {
    let raw = run_readonly_git(
        repo,
        &[
            "diff-tree",
            "--no-ext-diff",
            "--no-textconv",
            "--no-relative",
            "--no-color",
            "-r",
            "-M",
            "--raw",
            "-z",
            parent,
            merge,
            "--",
        ],
        None,
    )
    .map_err(|error| error.to_string())?;
    parse_raw_diff_entries(&raw, prefix)
}

// Keep each merge as a delta-free lineage node with one synthetic lineage parent per
// real parent so per-parent rename/addition deltas never flatten across branches.
fn expand_direct_merges<F>(
    commits: Vec<ActivityCommit>,
    mut parent_deltas: F,
) -> Result<Vec<ActivityCommit>, String>
where
    F: FnMut(&str, &str) -> Result<Vec<ActivityDelta>, String>,
{
    let known_ids: HashSet<String> = commits.iter().map(|c| c.id.clone()).collect();
    let mut expanded = Vec::with_capacity(commits.len());
    for mut commit in commits {
        if !commit.is_lineage_only() {
            expanded.push(commit);
            continue;
        }
        let real_parents = std::mem::take(&mut commit.parents);
        let mut synthetic_ids = Vec::with_capacity(real_parents.len());
        let mut intermediates = Vec::with_capacity(real_parents.len());
        for parent in real_parents {
            let synthetic_id = format!("{}:{parent}", commit.id);
            // Parents outside the captured commit set receive no propagated state.
            let files = if known_ids.contains(&parent) {
                parent_deltas(&parent, &commit.id)?
            } else {
                Vec::new()
            };
            synthetic_ids.push(synthetic_id.clone());
            intermediates.push(ActivityCommit {
                id: synthetic_id,
                lineage_only: true,
                parents: vec![parent],
                author_date: commit.author_date.clone(),
                commit_date: commit.commit_date.clone(),
                title: commit.title.clone(),
                files,
            });
        }
        commit.parents = synthetic_ids;
        commit.files.clear();
        expanded.push(commit);
        expanded.extend(intermediates);
    }
    Ok(expanded)
}

fn parse_activity_log(
    bytes: &[u8],
    direct: bool,
    prefix: &str,
) -> Result<Vec<ActivityCommit>, String> {
    let mut commits = Vec::new();
    let mut seen_merges = HashSet::new();
    let mut pos = 0;
    loop {
        skip_separators(bytes, &mut pos);
        if pos >= bytes.len() {
            break;
        }
        if bytes[pos] != b'\x1e' {
            return Err("Unexpected byte before Git activity commit header.".into());
        }
        pos += 1;
        let id = lossy(take_until_nul(bytes, &mut pos, "commit id")?);
        if !is_commit_sha(&id) {
            return Err(format!("Invalid Git commit id in activity output: {id}"));
        }
        let parents_raw = lossy(take_until_nul(bytes, &mut pos, "commit parents")?);
        let mut raw_parent_count = 0usize;
        let mut parents = Vec::new();
        for part in parents_raw.split(' ').filter(|part| !part.is_empty()) {
            if !is_commit_sha(part) {
                return Err(format!(
                    "Invalid Git parent commit id in activity output: {part}"
                ));
            }
            raw_parent_count += 1;
            if !parents.iter().any(|existing| existing == part) {
                parents.push(part.to_owned());
            }
        }
        if !direct {
            parents.truncate(1);
        }
        let author_date = lossy(take_until_nul(bytes, &mut pos, "author date")?);
        let commit_date = lossy(take_until_nul(bytes, &mut pos, "commit date")?);
        let title = lossy(take_until_nul(bytes, &mut pos, "commit subject")?);
        skip_separators(bytes, &mut pos);

        let mut raw_entries = Vec::new();
        while bytes.get(pos) == Some(&b':') {
            raw_entries.push(parse_raw_entry(bytes, &mut pos)?);
            skip_separators(bytes, &mut pos);
        }
        let mut numstats = HashMap::new();
        while pos < bytes.len() && bytes[pos] != b'\x1e' {
            let (key, stat) = parse_numstat_entry(bytes, &mut pos)?;
            numstats.insert(key, stat);
            skip_separators(bytes, &mut pos);
        }
        let files = build_commit_deltas(raw_entries, numstats, prefix)?;
        let lineage_only = direct && raw_parent_count > 1;
        if lineage_only {
            if !files.is_empty() {
                return Err(format!(
                    "Direct merge commit {id} unexpectedly included diff entries."
                ));
            }
            if !seen_merges.insert(id.clone()) {
                return Err(format!(
                    "Duplicate merge commit id in activity output: {id}"
                ));
            }
        }
        commits.push(ActivityCommit {
            id,
            lineage_only,
            parents,
            author_date,
            commit_date,
            title,
            files,
        });
    }
    Ok(commits)
}

fn parse_raw_diff_entries(bytes: &[u8], prefix: &str) -> Result<Vec<ActivityDelta>, String> {
    let mut files = Vec::new();
    let mut pos = 0;
    loop {
        skip_separators(bytes, &mut pos);
        if pos >= bytes.len() {
            break;
        }
        if bytes[pos] != b':' {
            return Err("Unexpected byte before Git diff-tree raw entry.".into());
        }
        let entry = parse_raw_entry(bytes, &mut pos)?;
        files.push(ActivityDelta {
            old_path: map_optional_path(entry.old_path, prefix),
            new_path: map_optional_path(entry.new_path, prefix),
            added: None,
            deleted: None,
            binary: false,
        });
    }
    Ok(files)
}

fn parse_raw_entry(bytes: &[u8], pos: &mut usize) -> Result<RawEntry, String> {
    let header = lossy(take_until_nul(bytes, pos, "raw diff header")?);
    let mut fields = header.split(' ');
    let (Some(_), Some(_), Some(_), Some(_), Some(status), None) = (
        fields.next(),
        fields.next(),
        fields.next(),
        fields.next(),
        fields.next(),
        fields.next(),
    ) else {
        return Err(format!("Invalid Git raw diff header: {header}"));
    };
    if status.starts_with('R') || status.starts_with('C') {
        let old = lossy(take_until_nul(bytes, pos, "raw rename/copy old path")?);
        let new = lossy(take_until_nul(bytes, pos, "raw rename/copy new path")?);
        Ok(RawEntry {
            old_path: status.starts_with('R').then(|| old.clone()),
            new_path: Some(new.clone()),
            numstat_key: (Some(old), new),
        })
    } else {
        let path = lossy(take_until_nul(bytes, pos, "raw entry path")?);
        Ok(RawEntry {
            old_path: (status != "A").then(|| path.clone()),
            new_path: (status != "D").then(|| path.clone()),
            numstat_key: (None, path),
        })
    }
}

fn parse_numstat_entry(
    bytes: &[u8],
    pos: &mut usize,
) -> Result<((Option<String>, String), NumStat), String> {
    let record = take_until_nul(bytes, pos, "numstat entry")?;
    let first_tab = record
        .iter()
        .position(|&b| b == b'\t')
        .ok_or("Invalid Git numstat record: missing first tab.")?;
    let after_first = &record[first_tab + 1..];
    let second_tab = after_first
        .iter()
        .position(|&b| b == b'\t')
        .ok_or("Invalid Git numstat record: missing second tab.")?;
    let added_raw = &record[..first_tab];
    let deleted_raw = &after_first[..second_tab];
    let path_raw = &after_first[second_tab + 1..];
    let binary = added_raw == b"-" && deleted_raw == b"-";
    let (added, deleted) = if binary {
        (None, None)
    } else {
        (parse_line_count(added_raw)?, parse_line_count(deleted_raw)?)
    };
    let stat = NumStat {
        added,
        deleted,
        binary: binary || added.is_none() || deleted.is_none(),
    };
    let key = if path_raw.is_empty() {
        let old = lossy(take_until_nul(bytes, pos, "numstat old path")?);
        let new = lossy(take_until_nul(bytes, pos, "numstat new path")?);
        (Some(old), new)
    } else {
        (None, lossy(path_raw))
    };
    Ok((key, stat))
}

fn build_commit_deltas(
    raw_entries: Vec<RawEntry>,
    mut numstats: HashMap<(Option<String>, String), NumStat>,
    prefix: &str,
) -> Result<Vec<ActivityDelta>, String> {
    let mut files = Vec::with_capacity(raw_entries.len());
    for entry in raw_entries {
        let (added, deleted, binary) = match numstats.remove(&entry.numstat_key) {
            Some(stat) => (stat.added, stat.deleted, stat.binary),
            None => (None, None, false),
        };
        files.push(ActivityDelta {
            old_path: map_optional_path(entry.old_path, prefix),
            new_path: map_optional_path(entry.new_path, prefix),
            added,
            deleted,
            binary,
        });
    }
    if !numstats.is_empty() {
        return Err("Git raw and numstat activity entries did not match.".into());
    }
    Ok(files)
}

fn map_checkout_path(path: String, prefix: &str) -> String {
    if prefix.is_empty() || path.is_empty() {
        path
    } else if let Some(rel) = path.strip_prefix(prefix) {
        rel.to_owned()
    } else {
        format!("../{path}")
    }
}

fn map_optional_path(path: Option<String>, prefix: &str) -> Option<String> {
    path.map(|value| map_checkout_path(value, prefix))
}

fn parse_line_count(value: &[u8]) -> Result<Option<u64>, String> {
    if value == b"-" {
        return Ok(None);
    }
    if value.is_empty() || !value.iter().all(u8::is_ascii_digit) {
        return Err("Invalid Git numstat count in activity output.".into());
    }
    let text = std::str::from_utf8(value)
        .map_err(|_| "Invalid UTF-8 in Git numstat count.".to_string())?;
    text.parse::<u64>()
        .map(Some)
        .map_err(|_| "Git numstat count overflows u64.".into())
}

fn take_until_nul<'a>(bytes: &'a [u8], pos: &mut usize, label: &str) -> Result<&'a [u8], String> {
    let rest = bytes
        .get(*pos..)
        .ok_or_else(|| format!("Truncated Git activity output reading {label}."))?;
    let end = rest
        .iter()
        .position(|&b| b == 0)
        .ok_or_else(|| format!("Missing NUL terminator in Git activity output for {label}."))?;
    *pos += end + 1;
    Ok(&rest[..end])
}

fn skip_separators(bytes: &[u8], pos: &mut usize) {
    while matches!(bytes.get(*pos), Some(b'\n' | b'\r' | b'\0')) {
        *pos += 1;
    }
}

fn is_commit_sha(value: &str) -> bool {
    (40..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn lossy(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

#[cfg(test)]
mod tests;
