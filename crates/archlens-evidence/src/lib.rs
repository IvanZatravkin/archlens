//! Measurements about captured code, as rows the query engine can select, join and attach.
//! @feature unified-query-engine-data-providers

use std::collections::{HashMap, HashSet};

use archlens_core::connectors::model::ConnectorResult;
use archlens_core::connectors::runtime::RuntimeInputFacts;
use archlens_core::review_bundle::MeasuredInputs;
use archlens_core::workspace::model::{ActivityFile, HistoryData};
use archlens_engine::graph::Engine;
use archlens_engine::graph::limits::{limit, listed_files, snapshot_facts};
use archlens_query::{referenced_families, requested_families};
use archlens_types::graph::attach::{Family, JoinKey};
use archlens_types::graph::{LimitScope, ProviderOutput};
use archlens_types::{EngineEntity, EngineLocation, EngineSnapshot};
use serde_json::Value;

// @topic line-diffing
pub struct ChangedFile {
    pub path: String,
    /// One-based head lines.
    pub added: Vec<u32>,
    /// Number of preceding head lines at each pure deletion.
    pub deletion_points: Vec<u32>,
    pub coarse: bool,
}

pub(crate) use archlens_types::graph::activity::activity_identities;
pub use archlens_types::graph::activity::{
    ActivityCommit, ActivityDelta, COMMIT_ID_PREFIX, HistoryMode, commit_entity_id,
};
pub use coverage::CoverageInput;
pub use tables::{DataTable, TableKey, TableRow};
pub use tags::{RESERVED_TAG_DIMENSIONS, is_valid_tag_dimension};

// @topic query-engine-evaluation
pub struct ExtraInputs<'a> {
    pub activity: Option<&'a [ActivityCommit]>,
    pub max_commit_files: usize,
    pub tables: Option<&'a [DataTable]>,
    pub llvm_cov: Option<&'a CoverageInput>,
    pub jest: Option<&'a CoverageInput>,
    pub tag_dimensions: Option<&'a [String]>,
}

impl ExtraInputs<'_> {
    pub(crate) fn has_commit_key(&self, key: &str) -> bool {
        key.strip_prefix(COMMIT_ID_PREFIX).is_some_and(|sha| {
            !sha.is_empty()
                && self
                    .activity
                    .is_some_and(|cs| cs.iter().any(|c| c.id == sha && !c.is_lineage_only()))
        })
    }
}

// @topic query-engine-evaluation
pub struct Inputs<'a> {
    pub history: Option<(&'a HistoryData, &'a str)>,
    pub measured: Option<&'a MeasuredInputs>,
    pub runtime: Option<&'a ConnectorResult<RuntimeInputFacts>>,
    pub changed: Option<&'a [ChangedFile]>,
    pub extra: Option<&'a ExtraInputs<'a>>,
}

struct Capture<'a> {
    head: &'a EngineSnapshot,
    code: &'a [ProviderOutput],
    inputs: Inputs<'a>,
}

impl Capture<'_> {
    fn matches_revision<F>(&self, input: &ConnectorResult<F>) -> bool {
        let revision = &input.checks.revision;
        revision.status == "matched"
            && self.head.revision.is_some()
            && revision.expected_revision == self.head.revision
    }
}

fn file_location(file: Option<&str>) -> EngineLocation {
    EngineLocation {
        file: file.unwrap_or_default().into(),
        line: u32::from(file.is_some()),
        column: u32::from(file.is_some()),
        end_line: None,
        end_column: None,
    }
}

fn function_entity(entity: &EngineEntity) -> bool {
    matches!(
        (entity.kind.as_str(), entity.subkind.as_deref()),
        ("declaration", Some("function"))
            | (
                "member",
                Some(
                    "function"
                        | "method"
                        | "constructor"
                        | "singleton-method"
                        | "getter"
                        | "setter"
                )
            )
    )
}

fn matches_v8_function_name(entity: &EngineEntity, name: &str) -> bool {
    if entity.name.as_deref() == Some(name) {
        return true;
    }
    if entity.kind != "member" {
        return false;
    }
    if entity.subkind.as_deref() == Some("constructor")
        || entity.name.as_deref() == Some("constructor")
    {
        return entity
            .qualified_name
            .as_deref()
            .and_then(|q| q.strip_suffix(".constructor"))
            .is_some_and(|owner| owner == name || owner.ends_with(&format!(".{name}")));
    }
    match entity.subkind.as_deref() {
        Some("getter") => name
            .strip_prefix("get ")
            .is_some_and(|prop| entity.name.as_deref() == Some(prop)),
        Some("setter") => name
            .strip_prefix("set ")
            .is_some_and(|prop| entity.name.as_deref() == Some(prop)),
        _ => false,
    }
}

// Engine spans end exclusively. Column one is the start of the next line.
fn last_line(at: &EngineLocation) -> Option<u32> {
    let (end, column) = at.end_line.zip(at.end_column)?;
    if at.line == 0 || at.column == 0 || column == 0 || (end, column) <= (at.line, at.column) {
        return None;
    }
    Some(end - u32::from(column == 1))
}

fn gap(
    output: &mut ProviderOutput,
    families: &[Family],
    path: Option<&str>,
    subject: Option<&str>,
    detail: String,
) {
    output.limit_scopes.insert(
        output.limits.len(),
        LimitScope {
            families: families.iter().map(|family| family.kind.into()).collect(),
            paths: path.map(|file| vec![file.into()]),
            subjects: subject.map(|id| vec![id.into()]),
        },
    );
    output
        .limits
        .push(limit(&output.provider, "not-collected", detail));
}

/// The commits must lead from base to head, each the parent of the next.
fn check_chain(history: &HistoryData) -> Result<(), String> {
    let mut seen = HashSet::new();
    let mut parent = history.base.as_deref();
    for event in &history.events {
        let id = event.id.as_deref();
        if parent.is_none() || event.parent.as_deref() != parent || !seen.insert(id) {
            return Err("Captured history is not a first-parent chain".to_string());
        }
        parent = id;
    }
    if parent.is_none() || parent != history.head.as_deref() {
        return Err("Captured history does not reach its pinned head".to_string());
    }
    Ok(())
}

// Resolve every file against the same post-commit paths before reversing renames.
fn previous_paths<'a>(
    live: &mut HashMap<String, &'a str>,
    files: &[ActivityFile],
) -> Vec<Option<&'a str>> {
    let keys: Vec<_> = files
        .iter()
        .map(|file| {
            live.get(&file.path)
                .copied()
                .filter(|_| file.status != "removed")
        })
        .collect();
    for file in files {
        if file.status == "added" || file.status == "renamed" {
            live.remove(&file.path);
        }
    }
    for (file, key) in files.iter().zip(&keys) {
        if file.status == "renamed"
            && let (Some(previous), Some(key)) = (&file.previous_path, key)
        {
            live.insert(previous.clone(), *key);
        }
    }
    keys
}

struct Source {
    families: &'static [Family],
    collect: fn(&Capture<'_>) -> Result<Option<ProviderOutput>, String>,
}

#[derive(Clone, Copy)]
struct Needs {
    history: bool,
    changes: bool,
    measurements: bool,
    code: bool,
    on_request: bool,
}

macro_rules! sources {
    ($($name:ident,)+) => {
        const SOURCES: &[(Source, Needs)] = &[$(($name::SOURCE, $name::NEEDS),)+];
    }
}

mod activity;
mod changed_functions;
mod coverage;
mod cpu;
mod discovery;
mod events;
mod frames;
mod gates;
mod history;
mod istanbul;
mod pairs;
mod tables;
mod tags;
mod tests;
mod traces;

sources! {
    history,
    istanbul,
    changed_functions,
    cpu,
    tests,
    traces,
    events,
    gates,
    frames,
    activity,
    pairs,
    tables,
    coverage,
    discovery,
    tags,
}

// The engine keeps the first entity for each id. Reject collisions before a
// second measurement can disappear and make a partial answer look complete.
impl Source {
    fn validate(
        &self,
        output: &ProviderOutput,
        head: &EngineSnapshot,
        code_ids: &HashSet<&str>,
        extra: Option<&ExtraInputs<'_>>,
        seen: &mut HashSet<String>,
    ) -> Result<(), String> {
        let provider = self.families[0].provider;
        let family = |kind: &str| self.families.iter().find(|f| f.kind == kind);
        if output.provider != provider
            || output.collected.iter().any(|kind| family(kind).is_none())
            || (output.collected.is_empty() && output.limits.is_empty())
        {
            return Err(format!("{provider}: invalid provider or collection scope"));
        }
        let mut files = None;
        for row in &output.entities {
            let id = &row.id;
            if code_ids.contains(id.as_str()) || !seen.insert(id.clone()) {
                return Err(format!("{provider}: duplicate row id {id}"));
            }
            let Some(family) = row.subkind.as_deref().and_then(family) else {
                return Err(format!("{provider}: unknown family on row {id}"));
            };
            if row.kind != "extension"
                || row.provider != provider
                || !output.collected.contains(family.kind)
            {
                return Err(format!("{provider}: invalid extension row {id}"));
            }
            if let Some(value) = row.attrs.as_ref().and_then(|a| a.get("joinKey")) {
                let valid = value.as_str().is_some_and(|key| match family.key {
                    JoinKey::EntityId => {
                        code_ids.contains(key) || extra.is_some_and(|x| x.has_commit_key(key))
                    }
                    JoinKey::File => files
                        .get_or_insert_with(|| {
                            listed_files(head).into_iter().collect::<HashSet<_>>()
                        })
                        .contains(key),
                });
                if !valid {
                    return Err(format!("{provider}: invalid joinKey on row {id}"));
                }
            }
        }
        Ok(())
    }
}

// @topic query-engine-evaluation
/// Every collector sees the same code, independent of the order of sources.
pub fn collect<'a>(
    head: &'a EngineSnapshot,
    code: &'a [ProviderOutput],
    inputs: Inputs<'a>,
) -> impl Iterator<Item = (&'static str, Result<ProviderOutput, String>)> + 'a {
    collect_sources(head, code, inputs, SOURCES.iter())
}

fn collect_sources<'a>(
    head: &'a EngineSnapshot,
    code: &'a [ProviderOutput],
    inputs: Inputs<'a>,
    sources: impl Iterator<Item = &'static (Source, Needs)> + 'a,
) -> impl Iterator<Item = (&'static str, Result<ProviderOutput, String>)> + 'a {
    let capture = Capture { head, code, inputs };
    let mut seen = HashSet::new();
    let mut code_ids = None;
    sources.filter_map(move |(source, _)| {
        let result = (source.collect)(&capture).transpose()?.and_then(|output| {
            let ids = code_ids.get_or_insert_with(|| {
                code.iter()
                    .flat_map(|p| &p.entities)
                    .map(|e| e.id.as_str())
                    .collect()
            });
            source.validate(&output, head, ids, capture.inputs.extra, &mut seen)?;
            Ok(output)
        });
        Some((source.families[0].provider, result))
    })
}

// @topic query-engine-evaluation
pub fn families() -> Vec<Family> {
    SOURCES
        .iter()
        .flat_map(|(s, _)| s.families.iter().copied())
        .collect()
}

// @topic query-engine-evaluation
pub fn engine(head: &EngineSnapshot, outputs: Vec<ProviderOutput>) -> Engine {
    let facts = snapshot_facts(head, &outputs);
    Engine::new(outputs, facts).with_families(families())
}

// @topic query-engine-evaluation
/// Requested providers for one side. Invalid recipes are diagnosed by the query engine.
#[derive(Default)]
pub struct Demand(Vec<Family>);

impl Demand {
    pub fn for_queries<'a>(queries: impl IntoIterator<Item = &'a Value>) -> Self {
        let known = families();
        Self(
            queries
                .into_iter()
                .flat_map(|q| requested_families(&known, q).unwrap_or_default())
                .collect(),
        )
    }

    fn requests(&self, source: &Source) -> bool {
        source.families.iter().any(|f| self.0.contains(f))
    }

    fn needs(&self, input: impl Fn(Needs) -> bool) -> bool {
        SOURCES
            .iter()
            .any(|(source, needs)| input(*needs) && self.requests(source))
    }

    /// Existing standalone recipes include history whenever a base is supplied.
    /// An endpoint comparison can also span unrelated revisions.
    pub fn history_with_base(&self) -> bool {
        !self.needs(|n| n.on_request) || self.needs(|n| n.history)
    }

    pub fn changes(&self) -> bool {
        self.needs(|n| n.changes)
    }

    pub fn measurements(&self) -> bool {
        self.needs(|n| n.measurements)
    }

    pub fn requests_kind(&self, kind: &str) -> bool {
        self.0.iter().any(|f| f.kind == kind)
    }

    pub fn code(&self) -> bool {
        self.needs(|n| n.code) || self.requests_kind("table-by-symbol")
    }

    pub fn collect<'a>(
        &'a self,
        head: &'a EngineSnapshot,
        code: &'a [ProviderOutput],
        inputs: Inputs<'a>,
    ) -> impl Iterator<Item = (&'static str, Result<ProviderOutput, String>)> + 'a {
        collect_sources(
            head,
            code,
            inputs,
            SOURCES
                .iter()
                .filter(move |(source, needs)| !needs.on_request || self.requests(source)),
        )
    }
}

// @topic query-engine-evaluation
/// History prerequisites are checked before the engine diagnoses invalid recipes.
pub fn query_uses_git_history(query: &Value) -> bool {
    Demand(referenced_families(&families(), query)).needs(|n| n.history)
}
