use std::collections::{BTreeSet, HashSet};

use archlens_engine::graph::Engine;
pub(super) use archlens_engine::graph::limits::{limit, location};
use archlens_types::graph::LimitScope;
use archlens_types::graph::attach::Family;
use archlens_types::languages::language_by_id;
use archlens_types::ts_types::UncertainImportSite;
use archlens_types::{EngineLimit, EngineRelation};
use indexmap::IndexSet;

use super::schema::{Scope, names_only_types};
use super::store::{Item, Store};

mod eligibility;
mod patterns;
mod refused;

use self::patterns::could_contain_source;

pub(super) use self::eligibility::{
    Previous, eligible_for, extension_families, extension_link_families, extension_link_suppliers,
};
pub(super) use self::refused::{is_refused, names_another, refused_limit};

type FamilyResolver<'s> = &'s dyn Fn(&[Item<'_>], &[String]) -> Vec<String>;

pub(super) fn detailed_import_limit(
    relation: &EngineRelation,
    site: &UncertainImportSite,
    runtime_only: bool,
) -> Option<EngineLimit> {
    if runtime_only && !site.gap.runtime {
        return None;
    }
    let mut limit = limit(
        &relation.provider,
        "unresolved-import",
        format!("Import '{}' has uncertain resolution", site.gap.specifier),
    );
    limit.location = Some(site.gap.location.clone());
    limit.relation = Some("imports".to_string());
    limit.type_only = Some(names_only_types(relation));
    limit.import_gap = Some(site.gap.clone());
    Some(limit)
}

fn matches_import_filter(limit: &EngineLimit, type_only: Option<bool>) -> bool {
    type_only.is_none()
        || limit.type_only.is_none()
        || type_only == limit.type_only
        || (type_only == Some(false) && limit.import_gap.as_ref().is_some_and(|gap| gap.runtime))
}

pub(super) struct StepDemand<'s> {
    pub(super) family: Option<Family>,
    pub(super) scope: Scope<'s>,
    pub(super) families: FamilyResolver<'s>,
}

fn has_family(collected: Option<&BTreeSet<String>>, family: &str, provider: &str) -> bool {
    if family == "declaration:exported" {
        return language_by_id(provider).is_some_and(|entry| entry.supports_exports());
    }
    collected.is_some_and(|collected| collected.contains(family))
}

pub(super) fn uncollected(
    store: &Store<'_>,
    demand: &StepDemand<'_>,
    index: usize,
    label: &str,
    eligible: &[String],
    input: &[Item<'_>],
) -> Vec<EngineLimit> {
    let mut found = Vec::new();
    for provider in eligible {
        let families = match demand.scope {
            Scope::Extensions(_) if index == 0 => extension_families(store, provider),
            Scope::ExtensionLink { role } => extension_link_families(store, provider, role),
            _ => (demand.families)(input, std::slice::from_ref(provider)),
        };
        let collected = store.coverage(provider).map(|c| &c.collected);
        for family in families {
            if demand.family.is_some_and(|f| f.provider != provider)
                || has_family(collected, &family, provider)
            {
                continue;
            }
            let detail = format!(
                "{provider} collects no {family} facts (step {}, {label}), so an empty answer would not mean none exist",
                index + 1
            );
            found.push(limit(provider, "not-collected", detail));
        }
    }
    found
}

/// Capture gaps that could change the answer to a step, one per provider that may have read them.
pub(super) fn capture_limits(
    store: &Store<'_>,
    providers: &[String],
    matches: impl Fn(&str) -> bool,
    globs: Option<&[String]>,
) -> Vec<EngineLimit> {
    let mut found = Vec::new();
    for (index, limit) in store.engine().read_limits(None).enumerate() {
        let Some(at) = &limit.location else {
            continue;
        };
        if limit.kind != "uncaptured"
            || !limit.provider.is_empty()
            || limit.target_file.is_some()
            || families_of(store.engine(), index).is_some()
        {
            continue;
        }
        for provider in providers {
            let affected = if limit.path_kind.as_deref() == Some("directory") {
                could_contain_source(store, &at.file, provider, globs)
            } else {
                matches(&at.file) && store.universe(provider).contains(&at.file)
            };
            if affected {
                found.push(EngineLimit {
                    provider: provider.clone(),
                    ..limit.clone()
                });
            }
        }
    }
    found
}

fn families_of(engine: &Engine, index: usize) -> Option<&[String]> {
    engine
        .limit_scope(index)
        .map(|scope| scope.families.as_slice())
        .or_else(|| engine.limit_families(index))
}

fn matches_family(candidate: &str, family: &str) -> bool {
    let nested = |outer: &str, inner: &str| {
        inner
            .strip_prefix(outer)
            .is_some_and(|rest| rest.starts_with(':'))
    };
    candidate == family
        || (candidate != "wgsl:canonical"
            && family != "wgsl:canonical"
            && (nested(family, candidate) || nested(candidate, family)))
}

/// What the current step looked at, which scopes a provider's per-family limits.
pub(super) struct Selection<'s> {
    pub entity_ids: HashSet<&'s str>,
    pub declarations: &'s [String],
    pub traversed: &'s [&'s EngineRelation],
    pub type_only: Option<bool>,
    pub paths: &'s IndexSet<String>,
    pub scoped: bool,
}

pub(super) enum Coverage {
    Direct,
    Cycles(fn(&EngineRelation) -> bool),
    Reverse,
    Transitive,
    InputSubjects(&'static str),
}

/// The store's per-family limits that reach this step.
pub(super) fn family_limits(
    store: &Store<'_>,
    families: &[String],
    eligible: &[String],
    input: &[Item<'_>],
    output: &[Item<'_>],
    selection: &Selection<'_>,
    coverage: Coverage,
) -> Vec<EngineLimit> {
    if families.is_empty() {
        return Vec::new();
    }
    let applies = |limit: &EngineLimit, scope: Option<&LimitScope>| {
        let imports = limit.relation.as_deref() == Some("imports");
        if !limit.provider.is_empty() && !eligible.contains(&limit.provider) {
            return false;
        }
        if imports && !matches_import_filter(limit, selection.type_only) {
            return false;
        }
        let subjects = scope.and_then(|s| s.subjects.as_ref());
        let paths = scope.and_then(|s| s.paths.as_ref());
        if imports && let Some(sites) = subjects {
            return selection
                .traversed
                .iter()
                .any(|r| r.site.as_ref().is_some_and(|site| sites.contains(site)));
        }
        if !selection.scoped {
            return true;
        }
        if let Coverage::InputSubjects(provider) = coverage
            && limit.provider == provider
            && let Some(subjects) = subjects
        {
            return input.iter().any(|e| subjects.contains(&e.id));
        }
        if subjects.is_some() || paths.is_some() {
            return subjects.is_some_and(|ids| {
                ids.iter()
                    .any(|id| selection.entity_ids.contains(id.as_str()))
            }) || paths
                .is_some_and(|files| files.iter().any(|file| selection.paths.contains(file)));
        }
        if matches!(coverage, Coverage::Reverse)
            && (limit.kind == "parse-error" || limit.kind == "unresolved-import" || imports)
        {
            return true;
        }
        let Some(at) = &limit.location else {
            return true;
        };
        let file = at.file.as_str();
        if limit.kind == "not-collected" && imports {
            if let Coverage::Cycles(runtime) = coverage
                && selection.traversed.iter().any(|edge| {
                    runtime(edge)
                        && edge
                            .to
                            .as_deref()
                            .and_then(|id| store.get(id))
                            .is_some_and(|e| e.kind == "generated" && e.location.file == file)
                })
            {
                return true;
            }
            return selection.declarations.iter().any(|d| d == file)
                || input.iter().any(|e| e.location.file == file)
                || (matches!(coverage, Coverage::Transitive)
                    && output.iter().any(|e| e.location.file == file));
        }
        if limit.path_kind.as_deref() == Some("directory") {
            return selection.paths.contains(file)
                || selection.paths.iter().any(|path| {
                    path.strip_prefix(file)
                        .is_some_and(|rest| rest.starts_with('/'))
                });
        }
        if let Some(target) = &limit.target_file {
            return selection.paths.contains(target);
        }
        !store.universe(&limit.provider).iter().any(|f| f == file) || selection.paths.contains(file)
    };
    store
        .engine()
        .read_limits(None)
        .enumerate()
        .filter_map(|(index, limit)| {
            let scope = store.engine().limit_scope(index);
            let scoped_to = families_of(store.engine(), index)?;
            let needed = families.iter().any(|family| {
                scoped_to
                    .iter()
                    .any(|candidate| matches_family(candidate, family))
            });
            (needed && applies(limit, scope)).then(|| limit.clone())
        })
        .collect()
}

/// Uncaptured files on the far side of an edge the step follows.
pub(super) fn boundary_limits(
    store: &Store<'_>,
    input: &[Item<'_>],
    output: &[Item<'_>],
    symbols_only: bool,
    type_only: Option<bool>,
) -> Vec<EngineLimit> {
    let consumers: HashSet<&str> = input
        .iter()
        .chain(output.iter())
        .map(|e| e.location.file.as_str())
        .collect();
    // A file without a module entity consumes nothing.
    let modules: HashSet<&str> = store
        .of_kind("module")
        .iter()
        .map(|m| m.location.file.as_str())
        .collect();
    let sites: HashSet<(&str, u32, u32)> = input
        .iter()
        .filter(|e| e.kind == "site")
        .map(|e| (e.location.file.as_str(), e.location.line, e.location.column))
        .collect();
    store
        .engine()
        .read_limits(None)
        .filter(|limit| {
            let Some(at) = &limit.location else {
                return false;
            };
            let symbols = limit.relation.as_deref() == Some("symbols");
            limit.kind == "uncaptured"
                && limit.target_file.is_some()
                && if symbols_only {
                    symbols && sites.contains(&(at.file.as_str(), at.line, at.column.max(1)))
                } else {
                    !symbols
                        && modules.contains(at.file.as_str())
                        && consumers.contains(at.file.as_str())
                }
                && matches_import_filter(limit, type_only)
        })
        .cloned()
        .collect()
}

/// The limits that keep a query's steps from certifying a result.
pub(super) fn blocking_limits(
    checks_resolution: bool,
    limits: &[EngineLimit],
) -> Vec<&EngineLimit> {
    limits
        .iter()
        .filter(|limit| match limit.kind.as_str() {
            "not-collected" | "uncaptured" | "parse-error" | "unresolved-call" => true,
            "unresolved-use" | "unresolved-import" => checks_resolution,
            _ => false,
        })
        .collect()
}

pub(super) struct LimitOptions {
    pub(super) detailed_import_gaps: bool,
    pub(super) rust_modules_only: bool,
}

/// The accumulated step limits joined with the store limits for the visited files and providers.
pub(super) fn collect_limits(
    engine: &Engine,
    accumulated: &[EngineLimit],
    scope: &[&str],
    touched: &[&str],
    reverse: &[&str],
    options: LimitOptions,
) -> Vec<EngineLimit> {
    let scope: HashSet<&str> = scope.iter().copied().collect();
    let unresolved = engine
        .read_limits(None)
        .enumerate()
        .filter(|(index, limit)| {
            if families_of(engine, *index).is_some() {
                return false;
            }
            let provider = limit.provider.as_str();
            let provider_touched = provider.is_empty() || touched.contains(&provider);
            let in_reverse =
                !reverse.is_empty() && (provider.is_empty() || reverse.contains(&provider));
            let file = limit.location.as_ref().map(|at| at.file.as_str());
            match limit.kind.as_str() {
                "parse-error" => {
                    provider_touched
                        && limit
                            .target_file
                            .as_deref()
                            .or(file)
                            .is_none_or(|f| scope.contains(f) || in_reverse)
                }
                "unresolved-use" if options.rust_modules_only && provider == "rust" => false,
                "unresolved-import" | "unresolved-use" => {
                    provider_touched && file.is_none_or(|f| scope.contains(f) || in_reverse)
                }
                // The snapshot's own gaps name no provider; a step claims those it may have read.
                "uncaptured" => {
                    limit.target_file.is_none()
                        && !provider.is_empty()
                        && touched.contains(&provider)
                        && file.is_none_or(|f| scope.contains(f))
                }
                _ => provider_touched,
            }
        })
        .map(|(_, limit)| limit);
    let mut seen = HashSet::new();
    accumulated
        .iter()
        .chain(unresolved)
        .map(|limit| {
            if options.detailed_import_gaps {
                project_import_gap(engine, limit.clone())
            } else {
                limit.clone()
            }
        })
        .filter(|limit| seen.insert(serde_json::to_string(limit).unwrap_or_default()))
        .collect()
}

fn project_import_gap(engine: &Engine, mut limit: EngineLimit) -> EngineLimit {
    if let Some(gap) = limit.import_gap.take() {
        let gap = engine
            .uncertain_import_for_gap(&gap)
            .map(|site| &site.gap)
            .unwrap_or(&gap);
        limit.location = Some(gap.location.clone());
        limit.specifier = Some(gap.specifier.clone());
        limit.reason = Some(gap.reason.clone());
    }
    limit
}
