//! Port of `src/report/engine-symbol.ts`.

use std::collections::{BTreeSet, HashSet};

use archlens_engine::graph::Engine;
use archlens_query::{EngineQuery, FileSelection};
use archlens_types::languages::{language_by_id, language_for_path};
use archlens_types::ts_types::{EngineEntity, EngineLimit};

// @topic anchor-resolution
#[derive(Clone, Debug, PartialEq)]
pub enum SymbolPresence {
    Found { entity: Box<EngineEntity> },
    Absent,
    Unknown { reason: String },
}

// @topic anchor-resolution
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SymbolRef {
    pub file: String,
    pub qualified_name: String,
}

fn is_blocking_limit(limit: &EngineLimit) -> bool {
    matches!(
        limit.kind.as_str(),
        "not-collected" | "parse-error" | "uncaptured"
    )
}

fn is_limit_relevant_to_file(
    limit: &EngineLimit,
    file: &str,
    providers: Option<&BTreeSet<String>>,
) -> bool {
    let at = limit
        .location
        .as_ref()
        .map(|location| location.file.as_str());
    if at == Some(file) || limit.target_file.as_deref() == Some(file) {
        return true;
    }
    if limit.path_kind.as_deref() == Some("directory")
        && let Some(directory) = at
    {
        return directory == "."
            || file
                .strip_prefix(directory)
                .is_some_and(|rest| rest.starts_with('/'));
    }
    if at.is_none() && limit.target_file.is_none() {
        return providers.is_none_or(|providers| {
            limit.provider.is_empty() || providers.contains(&limit.provider)
        });
    }
    false
}

// @topic anchor-resolution
/// Strips the Go package prefix that `arch-engine` prepends to qualified names (the
/// repo-relative directory, or the declared package name at the repo root).
pub fn strip_go_package_prefix(file: &str, qualified_name: &str) -> Option<String> {
    if let Some((directory, _)) = file.rsplit_once('/').filter(|(d, _)| !d.is_empty()) {
        return qualified_name
            .strip_prefix(directory)?
            .strip_prefix('.')
            .filter(|rest| !rest.is_empty())
            .map(str::to_string);
    }
    qualified_name
        .split_once('.')
        .filter(|(package, rest)| !package.is_empty() && !rest.is_empty())
        .map(|(_, rest)| rest.to_string())
}

pub(crate) fn strip_package_prefix(entity: &EngineEntity, name: &str) -> Option<String> {
    if !language_by_id(&entity.provider)?.has_package_prefix() {
        return None;
    }
    strip_go_package_prefix(&entity.location.file, name)
}

// @topic anchor-resolution
pub fn matches_entity_qualified_name(entity: &EngineEntity, qualified_name: &str) -> bool {
    let attr = entity
        .attrs
        .as_ref()
        .and_then(|attrs| attrs.get("qualifiedName"))
        .and_then(|value| value.as_str());
    let own = entity.qualified_name.as_deref();
    if own == Some(qualified_name) || attr == Some(qualified_name) {
        return true;
    }
    if own.is_none() && attr.is_none() {
        return entity.name.as_deref() == Some(qualified_name);
    }
    [own, attr]
        .into_iter()
        .flatten()
        .any(|name| strip_package_prefix(entity, name).as_deref() == Some(qualified_name))
}

fn dedupe_limits<'a>(limits: impl Iterator<Item = &'a EngineLimit>) -> Vec<&'a EngineLimit> {
    let mut seen = HashSet::new();
    limits
        .filter(|limit| {
            seen.insert((
                limit.kind.as_str(),
                limit.provider.as_str(),
                limit.location.as_ref().map_or("", |l| l.file.as_str()),
                limit.target_file.as_deref().unwrap_or(""),
                limit.detail.as_str(),
            ))
        })
        .collect()
}

// @topic anchor-resolution
/// Splits a `file#QualifiedName` symbol reference.
pub fn split_symbol_ref(raw_symbol: &str) -> Option<SymbolRef> {
    let (file, qualified_name) = raw_symbol.split_once('#')?;
    (!file.is_empty() && !qualified_name.is_empty()).then(|| SymbolRef {
        file: file.to_string(),
        qualified_name: qualified_name.to_string(),
    })
}

fn unknown(reason: String) -> SymbolPresence {
    SymbolPresence::Unknown { reason }
}

// @topic anchor-resolution
/// Probes an engine for an exact qualified declaration or member within `file`.
pub fn presence(engine: Option<&Engine>, file: &str, qualified_name: &str) -> SymbolPresence {
    let Some(engine) = engine else {
        return unknown(format!("No syntax engine available for {file}"));
    };
    if file.is_empty() || qualified_name.is_empty() {
        return unknown("Symbol lookup requires both file and qualifiedName".to_string());
    }
    // YAML is declaration-only; querying its members adds a spurious `not-collected` limit.
    let members = language_for_path(file).is_none_or(|entry| !entry.declaration_only());
    let results = [
        Some(FileSelection::Modules),
        Some(FileSelection::Declarations),
        members.then_some(FileSelection::Members),
    ]
    .into_iter()
    .flatten()
    .map(|selection| engine.query_files(file, selection))
    .collect::<Result<Vec<_>, _>>();
    // A query that cannot run proves nothing about the symbol.
    let results = match results {
        Ok(results) => results,
        Err(error) => return unknown(error.message),
    };

    let in_file = |entity: &&EngineEntity| entity.location.file == file;
    let has_module = results[0].items.iter().any(|entity| in_file(&entity));
    let mut providers: BTreeSet<String> = results
        .iter()
        .flat_map(|result| result.items.iter().filter(in_file))
        .map(|entity| entity.provider.clone())
        .collect();
    let query_limits: Vec<&EngineLimit> = results.iter().flat_map(|r| &r.limits).collect();
    for limit in &query_limits {
        if !limit.provider.is_empty() && is_limit_relevant_to_file(limit, file, None) {
            providers.insert(limit.provider.clone());
        }
    }
    let blocking = dedupe_limits(
        query_limits
            .iter()
            .copied()
            .filter(|limit| is_limit_relevant_to_file(limit, file, None))
            .chain(
                engine
                    .read_limits(None)
                    .filter(|limit| is_limit_relevant_to_file(limit, file, Some(&providers))),
            )
            .filter(|limit| is_blocking_limit(limit)),
    );
    if !blocking.is_empty() {
        let details: Vec<&str> = blocking.iter().map(|limit| limit.detail.as_str()).collect();
        return unknown(details.join("; "));
    }

    let mut ids = HashSet::new();
    let matches: Vec<&EngineEntity> = results[1..]
        .iter()
        .flat_map(|result| &result.items)
        .filter(|entity| in_file(entity) && matches_entity_qualified_name(entity, qualified_name))
        .filter(|entity| ids.insert(entity.id.as_str()))
        .collect();
    match matches.as_slice() {
        [only] => SymbolPresence::Found {
            entity: Box::new((*only).clone()),
        },
        [] if !has_module => unknown(format!("File {file} was not parsed by any syntax provider")),
        [] => SymbolPresence::Absent,
        many => {
            let lines: Vec<String> = many
                .iter()
                .map(|entity| format!("line {}", entity.location.line))
                .collect();
            unknown(format!(
                "Ambiguous symbol \"{qualified_name}\" in {file} ({} definitions: {})",
                many.len(),
                lines.join(", ")
            ))
        }
    }
}

// @topic anchor-resolution
/// Resolves a `file#QualifiedName` symbol string.
pub fn resolve_engine_symbol(engine: Option<&Engine>, raw_symbol: &str) -> SymbolPresence {
    match split_symbol_ref(raw_symbol) {
        Some(parsed) => presence(engine, &parsed.file, &parsed.qualified_name),
        None => unknown(format!(
            "Symbol \"{raw_symbol}\" must be qualified as file#QualifiedName"
        )),
    }
}
