//! File co-change pairs derived from the shared activity series and captured imports.

use std::collections::{HashMap, HashSet};

use archlens_engine::graph::limits::limit;
use archlens_engine::snapshot::utf16_cmp;
use archlens_types::graph::attach::{Family, JoinKey};
use archlens_types::graph::{LimitScope, ProviderOutput};
use archlens_types::{EngineEntity, EngineLimit, EngineRelation, EngineSnapshot};
use serde_json::{Value, json};

use super::{Capture, Needs, Source, file_location};
use crate::{ActivityCommit, activity_identities};

const IMPORT_FAMILY: &str = "imports";
const IMPORT_FAMILY_PREFIX: &str = "imports:";
const IMPORT_RELATIONS: [&str; 2] = [IMPORT_FAMILY, "re-exports"];

const FILE_PAIR: Family = Family {
    kind: "git-file-pair",
    provider: "git-pairs",
    key: JoinKey::File,
    link_roles: &[],
};
pub(super) const NEEDS: Needs = Needs {
    history: false,
    changes: false,
    measurements: false,
    code: true,
    on_request: true,
};
pub(super) const SOURCE: Source = Source {
    families: &[FILE_PAIR],
    collect,
};

struct ProviderImports<'a> {
    collects_imports: bool,
    has_modules: bool,
    universe: HashSet<&'a str>,
    modules: HashSet<&'a str>,
    gap: Option<String>,
}

struct Coverage<'a> {
    head: &'a EngineSnapshot,
    edges: HashSet<(&'a str, &'a str)>,
    file_gaps: HashMap<&'a str, String>,
    dir_gaps: Vec<(&'a str, String)>,
    providers: Vec<ProviderImports<'a>>,
}

impl<'a> Coverage<'a> {
    fn build(head: &'a EngineSnapshot, code: &'a [ProviderOutput]) -> Self {
        let entity_file: HashMap<&'a str, &'a str> = code
            .iter()
            .flat_map(|o| &o.entities)
            .filter(|e| e.kind != "package" && !e.location.file.is_empty())
            .map(|e| (e.id.as_str(), e.location.file.as_str()))
            .collect();
        let mut cov = Self {
            head,
            edges: HashSet::new(),
            file_gaps: HashMap::new(),
            dir_gaps: Vec::new(),
            providers: Vec::with_capacity(code.len()),
        };
        for output in code {
            let mut p = ProviderImports {
                collects_imports: output.collected.contains(IMPORT_FAMILY),
                has_modules: output.collected.contains("module"),
                universe: output.universe.iter().map(String::as_str).collect(),
                modules: output
                    .entities
                    .iter()
                    .filter(|e| e.kind == "module" && !e.location.file.is_empty())
                    .map(|e| e.location.file.as_str())
                    .collect(),
                gap: None,
            };
            cov.add_relations(output, &entity_file);
            for site in output.uncertain_import_sites.values() {
                let msg = format!(
                    "Import '{}' has uncertain resolution ({}).",
                    site.gap.specifier, site.gap.reason
                );
                add_gap(&mut cov.file_gaps, site.gap.location.file.as_str(), &msg);
            }
            cov.add_limits(output, &entity_file, &mut p.gap);
            cov.providers.push(p);
        }
        cov
    }

    fn add_relations(&mut self, out: &'a ProviderOutput, files: &HashMap<&'a str, &'a str>) {
        for rel in &out.relations {
            let import = IMPORT_RELATIONS.contains(&rel.kind.as_str());
            if !import || rel.external == Some(true) {
                continue;
            }
            let from = files
                .get(rel.from.as_str())
                .copied()
                .or_else(|| (!rel.location.file.is_empty()).then_some(rel.location.file.as_str()));
            if !rel.resolved {
                if let Some(f) = from {
                    let msg = "Unresolved import prevents confirming absence of a link.";
                    add_gap(&mut self.file_gaps, f, msg);
                }
            } else if let (Some(f), Some(t)) = (from, target_file(rel, files))
                && f != t
            {
                self.edges.insert(pair_key(f, t));
            }
        }
    }

    fn add_limits(
        &mut self,
        out: &'a ProviderOutput,
        files: &HashMap<&'a str, &'a str>,
        provider_gap: &mut Option<String>,
    ) {
        for (idx, entry) in out.limits.iter().enumerate() {
            if !affects_imports(out, idx, entry) {
                continue;
            }
            let scope = out.limit_scopes.get(&idx);
            let scope_paths = scope.and_then(|s| s.paths.as_deref());
            let mut scoped = scope_paths.is_some();
            for path in scope_paths.into_iter().flatten() {
                add_gap(&mut self.file_gaps, path, &entry.detail);
            }
            let subjects = scope.and_then(|s| s.subjects.as_deref());
            for id in subjects.into_iter().flatten() {
                if let Some(&f) = files.get(id.as_str()) {
                    scoped = true;
                    add_gap(&mut self.file_gaps, f, &entry.detail);
                }
            }
            if let Some(t) = entry.target_file.as_deref().filter(|s| !s.is_empty()) {
                scoped = true;
                add_gap(&mut self.file_gaps, t, &entry.detail);
            }
            if let Some(at) = entry.location.as_ref().filter(|l| !l.file.is_empty())
                && scope_paths.is_none()
            {
                scoped = true;
                if entry.path_kind.as_deref() == Some("directory") {
                    self.dir_gaps.push((at.file.as_str(), entry.detail.clone()));
                } else {
                    add_gap(&mut self.file_gaps, at.file.as_str(), &entry.detail);
                }
            }
            if !scoped {
                provider_gap.get_or_insert_with(|| entry.detail.clone());
            }
        }
    }

    fn unmeasured(&self, file: &str) -> Option<String> {
        if !self.head.files.contains_key(file) {
            return Some(format!("Source file {file} is not captured in head."));
        }
        if let Some(msg) = self.file_gaps.get(file) {
            return Some(msg.clone());
        }
        let dir_hit = self.dir_gaps.iter().find(|(dir, _)| {
            file == *dir || file.strip_prefix(*dir).is_some_and(|r| r.starts_with('/'))
        });
        if let Some((_, msg)) = dir_hit {
            return Some(msg.clone());
        }
        let mut covered = false;
        for p in &self.providers {
            if !p.universe.contains(file) && !p.modules.contains(file) {
                continue;
            }
            if let Some(msg) = &p.gap {
                return Some(msg.clone());
            }
            if p.collects_imports && p.has_modules && !p.modules.contains(file) {
                return Some(format!("Import facts for {file} were not collected."));
            }
            covered |= p.collects_imports;
        }
        (!covered).then(|| format!("Import coverage is unavailable for {file}."))
    }
}

fn pair_key<'a>(a: &'a str, b: &'a str) -> (&'a str, &'a str) {
    if utf16_cmp(a, b).is_le() {
        (a, b)
    } else {
        (b, a)
    }
}

fn add_gap<'a>(gaps: &mut HashMap<&'a str, String>, file: &'a str, detail: &str) {
    if !file.is_empty() {
        gaps.entry(file).or_insert_with(|| detail.to_owned());
    }
}

fn target_file<'a>(rel: &'a EngineRelation, files: &HashMap<&'a str, &'a str>) -> Option<&'a str> {
    if let Some(&f) = rel.to.as_deref().and_then(|to| files.get(to)) {
        return Some(f);
    }
    let from_attr = rel.attrs.as_ref().and_then(|a| a.get("targetFile"));
    from_attr
        .and_then(Value::as_str)
        .filter(|f| !f.is_empty())
        .or_else(|| rel.to.is_none().then_some(rel.to_text.as_deref()).flatten())
        .filter(|f| !f.is_empty())
}

fn affects_imports(out: &ProviderOutput, idx: usize, entry: &EngineLimit) -> bool {
    let fams = out
        .limit_scopes
        .get(&idx)
        .map(|s| s.families.as_slice())
        .or_else(|| out.limit_families.get(&idx).map(Vec::as_slice));
    if let Some(fams) = fams {
        return fams
            .iter()
            .any(|f| f == IMPORT_FAMILY || f.starts_with(IMPORT_FAMILY_PREFIX));
    }
    let rel = entry.relation.as_deref();
    rel != Some("symbols")
        && (rel == Some(IMPORT_FAMILY)
            || matches!(
                entry.kind.as_str(),
                "unresolved-import"
                    | "unresolved-use"
                    | "parse-error"
                    | "not-collected"
                    | "uncaptured"
            ))
}

fn push_limit(out: &mut ProviderOutput, kind: &str, subject: Option<(&str, &str)>, detail: String) {
    out.limit_scopes.insert(
        out.limits.len(),
        LimitScope {
            families: vec![FILE_PAIR.kind.into()],
            subjects: subject.map(|(id, _)| vec![id.to_owned()]),
            paths: None,
        },
    );
    out.limits.push(EngineLimit {
        location: subject.map(|(_, left)| file_location(Some(left))),
        ..limit(&out.provider, kind, detail)
    });
}

struct PairCounts<'a> {
    files: HashMap<&'a str, u64>,
    pairs: HashMap<(&'a str, &'a str), u64>,
    excluded: u64,
}

fn count_pairs<'a>(
    commits: &[ActivityCommit],
    identities: &'a [Vec<Option<String>>],
    max_files: usize,
) -> PairCounts<'a> {
    let mut out = PairCounts {
        files: HashMap::new(),
        pairs: HashMap::new(),
        excluded: 0,
    };
    for (commit, resolved) in commits.iter().zip(identities) {
        if commit.is_lineage_only() {
            continue;
        }
        if commit.files.len() > max_files {
            out.excluded += 1;
            continue;
        }
        let mut files: Vec<&str> = resolved.iter().filter_map(Option::as_deref).collect();
        files.sort_unstable_by(|a, b| utf16_cmp(a, b));
        files.dedup();
        for &file in &files {
            *out.files.entry(file).or_insert(0) += 1;
        }
        for (i, &left) in files.iter().enumerate() {
            for &right in &files[i + 1..] {
                *out.pairs.entry((left, right)).or_insert(0) += 1;
            }
        }
    }
    out
}

fn linked(out: &mut ProviderOutput, cov: &Coverage<'_>, id: &str, l: &str, r: &str) -> Value {
    if cov.edges.contains(&pair_key(l, r)) {
        return Value::Bool(true);
    }
    let why = match (cov.unmeasured(l), cov.unmeasured(r)) {
        (None, None) => return Value::Bool(false),
        (Some(a), Some(b)) if a == b => a,
        (Some(a), Some(b)) => format!("{a} {b}"),
        (Some(g), None) | (None, Some(g)) => g,
    };
    let msg = format!("Import link between {l} and {r} is unknown: {why}");
    push_limit(out, "not-collected", Some((id, l)), msg);
    Value::Null
}

fn collect(capture: &Capture<'_>) -> Result<Option<ProviderOutput>, String> {
    let Some((extra, commits)) = capture
        .inputs
        .extra
        .and_then(|e| e.activity.map(|c| (e, c)))
    else {
        return Ok(None);
    };
    if extra.max_commit_files == 0 {
        return Err("maxCommitFiles must be a positive integer.".into());
    }
    let ids = activity_identities(capture.head, commits);
    if ids.len() != commits.len()
        || commits
            .iter()
            .zip(&ids)
            .any(|(c, p)| c.files.len() != p.len())
    {
        return Err("Activity identity mapping does not match commit deltas.".into());
    }
    let pair_counts = count_pairs(commits, &ids, extra.max_commit_files);
    let cov = Coverage::build(capture.head, capture.code);
    let mut rows: Vec<_> = pair_counts.pairs.into_iter().collect();
    rows.sort_by(|(a, ac), (b, bc)| {
        bc.cmp(ac)
            .then_with(|| utf16_cmp(a.0, b.0))
            .then_with(|| utf16_cmp(a.1, b.1))
    });
    let mut out = ProviderOutput {
        provider: FILE_PAIR.provider.into(),
        ..Default::default()
    };
    if pair_counts.excluded > 0 {
        let msg = format!(
            "{} commit(s) exceeded maxCommitFiles ({}) and were excluded.",
            pair_counts.excluded, extra.max_commit_files
        );
        push_limit(&mut out, "commit-cutoff", None, msg);
    }
    for ((left, right), common) in rows {
        let (lc, rc) = (pair_counts.files[left], pair_counts.files[right]);
        let id = format!("{}:{}:{left}:{right}", FILE_PAIR.provider, left.len());
        let link = linked(&mut out, &cov, &id, left, right);
        let attrs = json!({
            "left": left, "right": right, "common": common,
            "leftCommits": lc, "rightCommits": rc,
            "leftShare": common as f64 / lc as f64,
            "rightShare": common as f64 / rc as f64,
            "linked": link,
        });
        out.entities.push(EngineEntity {
            id,
            kind: "extension".into(),
            subkind: Some(FILE_PAIR.kind.into()),
            provider: FILE_PAIR.provider.into(),
            name: Some(format!("{left} <-> {right}")),
            qualified_name: None,
            exported: None,
            location: file_location(Some(left)),
            certainty: "syntax".into(),
            text: None,
            attrs: Some(attrs),
        });
    }
    out.collected.insert(FILE_PAIR.kind.into());
    Ok(Some(out))
}

#[cfg(test)]
mod tests;
