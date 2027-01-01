use std::collections::HashSet;

use archlens_types::EngineRelation;
use archlens_types::languages::COMPILER_PROVIDER;
use indexmap::IndexSet;
use regex::Regex;

use super::super::schema::{QueryError, Scope, glob, matches_role};
use super::super::store::{Item, Store};
use super::patterns::{could_contain_source, provider_could_match};
use super::{StepDemand, families_of, matches_family};

/// What the steps before the current one selected and looked at.
pub(in crate::query) struct Previous<'s> {
    pub(in crate::query) entity_providers: HashSet<&'s str>,
    pub(in crate::query) paths: &'s IndexSet<String>,
    pub(in crate::query) declarations: &'s [String],
    pub(in crate::query) providers: &'s IndexSet<String>,
}

pub(in crate::query) fn extension_families(store: &Store<'_>, provider: &str) -> Vec<String> {
    let registered: Vec<String> = store
        .engine()
        .families()
        .iter()
        .filter(|family| family.provider == provider)
        .map(|family| family.kind.to_string())
        .collect();
    if registered.is_empty() {
        vec!["extension".into()]
    } else {
        registered
    }
}

pub(in crate::query) fn extension_link_families(
    store: &Store<'_>,
    provider: &str,
    role: Option<&str>,
) -> Vec<String> {
    let role_kinds: Vec<String> = store
        .engine()
        .families()
        .iter()
        .filter(|family| {
            family.provider == provider
                && !family.link_roles.is_empty()
                && role.is_none_or(|wanted| family.link_roles.contains(&wanted))
        })
        .map(|family| family.kind.to_string())
        .collect();
    if role_kinds.is_empty() {
        vec!["relation:extension-link".into()]
    } else {
        role_kinds
    }
}

fn has_extension_evidence(store: &Store<'_>, provider: &str) -> bool {
    store
        .coverage(provider)
        .is_some_and(|coverage| coverage.collected.contains("extension"))
        || store
            .of_kind("extension")
            .iter()
            .any(|entity| entity.provider == provider)
        || store
            .engine()
            .read_limits(None)
            .enumerate()
            .any(|(index, limit)| {
                limit.provider == provider
                    && families_of(store.engine(), index).is_some_and(|families| {
                        families
                            .iter()
                            .any(|family| matches_family(family, "extension"))
                    })
            })
}

pub(in crate::query) fn extension_link_suppliers(
    store: &Store<'_>,
    owners: Option<&[&'static str]>,
    role: Option<&str>,
    walked: &[&EngineRelation],
) -> Vec<String> {
    if let Some(owners) = owners {
        return owners.iter().map(|owner| (*owner).to_string()).collect();
    }
    let mut suppliers: IndexSet<String> = walked
        .iter()
        .map(|relation| relation.provider.clone())
        .collect();
    for coverage in store.engine().providers() {
        let provider = coverage.provider.as_str();
        let has_link = store.engine().all_relations().iter().any(|relation| {
            relation.provider == provider
                && relation.kind == "extension-link"
                && matches_role(relation, role)
        });
        let has_coverage = coverage.collected.contains("relation:extension-link");
        let has_limit = store
            .engine()
            .read_limits(None)
            .enumerate()
            .any(|(index, limit)| {
                limit.provider == provider
                    && families_of(store.engine(), index).is_some_and(|families| {
                        families
                            .iter()
                            .any(|family| matches_family(family, "relation:extension-link"))
                    })
            });
        let is_role_supplier = role.is_none()
            && store
                .engine()
                .families()
                .iter()
                .any(|family| family.provider == provider && !family.link_roles.is_empty());
        if has_link || has_coverage || has_limit || is_role_supplier {
            suppliers.insert(provider.to_string());
        }
    }
    suppliers.into_iter().collect()
}

/// The providers whose facts a step can depend on: those of the set it works on. At the start
/// that is every provider, except that a `files` glob only concerns those with a source it
/// matches.
pub(in crate::query) fn eligible_for(
    store: &Store<'_>,
    demand: &StepDemand<'_>,
    input: Option<&[Item<'_>]>,
    previous: &Previous<'_>,
    owners: Option<&[&'static str]>,
) -> Result<Vec<String>, QueryError> {
    let scope = demand.scope;
    if let Scope::Reached { .. } = scope {
        return Ok(owners
            .into_iter()
            .flatten()
            .map(|s| s.to_string())
            .collect());
    }
    if let Some(input) = input.filter(|input| !input.is_empty()) {
        return Ok(eligible_from_items(store, demand, input, previous, owners));
    }
    if input.is_some() {
        return Ok(eligible_after_empty_input(store, previous, owners));
    }
    eligible_without_input(store, owners, scope)
}

fn owns(owners: Option<&[&'static str]>, provider: &str) -> bool {
    owners.is_some_and(|owners| owners.contains(&provider))
}

fn eligible_owner(store: &Store<'_>, provider: &str, owners: Option<&[&'static str]>) -> bool {
    owns(owners, provider)
        || !store
            .engine()
            .families()
            .iter()
            .any(|family| family.provider == provider)
}

fn narrowed(providers: Vec<String>, owners: Option<&[&'static str]>) -> Vec<String> {
    if providers.iter().any(|provider| owns(owners, provider)) {
        providers
            .into_iter()
            .filter(|provider| owns(owners, provider))
            .collect()
    } else {
        providers
    }
}

fn eligible_from_items(
    store: &Store<'_>,
    demand: &StepDemand<'_>,
    input: &[Item<'_>],
    previous: &Previous<'_>,
    owners: Option<&[&'static str]>,
) -> Vec<String> {
    let mut providers: IndexSet<String> = input
        .iter()
        .map(|entity| entity.provider.clone())
        .filter(|provider| eligible_owner(store, provider, owners))
        .collect();
    if !previous.declarations.is_empty() {
        let seen: Vec<String> = providers.iter().cloned().collect();
        if matches!(demand.scope, Scope::Paths { .. })
            || (demand.families)(input, &seen)
                .iter()
                .any(|family| ["imports", "site:import", "site"].contains(&family.as_str()))
        {
            providers.insert(COMPILER_PROVIDER.into());
        }
    }

    if let Scope::IncludePrevious(provider) = demand.scope
        && previous.providers.contains(provider)
    {
        providers.insert(provider.into());
    }
    narrowed(providers.into_iter().collect(), owners)
}

fn eligible_after_empty_input(
    store: &Store<'_>,
    previous: &Previous<'_>,
    owners: Option<&[&'static str]>,
) -> Vec<String> {
    let nothing_seen = previous.entity_providers.is_empty() && previous.paths.is_empty();
    let providers: Vec<String> = previous
        .providers
        .iter()
        .filter(|provider| eligible_owner(store, provider, owners))
        .cloned()
        .collect();
    narrowed(providers, owners)
        .into_iter()
        .filter(|provider| {
            previous.entity_providers.contains(provider.as_str())
                || store
                    .universe(provider)
                    .iter()
                    .any(|file| previous.paths.contains(file))
                || nothing_seen
        })
        .collect()
}

fn eligible_without_input(
    store: &Store<'_>,
    owners: Option<&[&'static str]>,
    scope: Scope<'_>,
) -> Result<Vec<String>, QueryError> {
    let all = store
        .engine()
        .providers()
        .iter()
        .map(|provider| &provider.provider);

    let globs = match scope {
        Scope::OpeningProvider(provider)
        | Scope::Paths {
            provider: Some(provider),
            ..
        } => {
            return Ok(all
                .filter(|candidate| *candidate == provider)
                .cloned()
                .collect());
        }
        Scope::Extensions(native) => {
            let mut providers = IndexSet::new();
            for provider in all {
                if store
                    .engine()
                    .families()
                    .iter()
                    .any(|family| family.provider == provider.as_str())
                    || provider == native
                    || has_extension_evidence(store, provider)
                {
                    providers.insert(provider.clone());
                }
            }
            return Ok(providers.into_iter().collect());
        }
        Scope::Paths {
            globs,
            provider: None,
        } => globs,
        Scope::Selected
        | Scope::ExtensionLink { .. }
        | Scope::Reached { .. }
        | Scope::IncludePrevious(_) => None,
    };
    let providers: Vec<String> = store
        .engine()
        .providers()
        .iter()
        .map(|provider| &provider.provider)
        .filter(|provider| eligible_owner(store, provider, owners))
        .cloned()
        .collect();
    let providers = narrowed(providers, owners);
    let Some(globs) = globs else {
        return Ok(providers);
    };
    eligible_matching_globs(store, providers, globs)
}

fn eligible_matching_globs(
    store: &Store<'_>,
    providers: Vec<String>,
    globs: &[String],
) -> Result<Vec<String>, QueryError> {
    let patterns: Vec<Regex> = globs
        .iter()
        .map(|pattern| glob(pattern))
        .collect::<Result<_, _>>()?;
    let mut eligible = Vec::new();
    for provider in providers {
        let universe = store.universe(&provider);
        let mut found = universe
            .iter()
            .any(|file| patterns.iter().any(|pattern| pattern.is_match(file)))
            || store.engine().read_limits(None).any(|limit| {
                limit.path_kind.as_deref() == Some("directory")
                    && limit.location.as_ref().is_some_and(|at| {
                        could_contain_source(store, &at.file, &provider, Some(globs))
                    })
            });
        let parsed_modules = store
            .coverage(&provider)
            .is_some_and(|coverage| coverage.collected.contains("module"));
        if !found && universe.is_empty() && !parsed_modules {
            for query in globs {
                found |= provider_could_match(store, &provider, query)?;
            }
        }
        if found {
            eligible.push(provider);
        }
    }
    Ok(eligible)
}
