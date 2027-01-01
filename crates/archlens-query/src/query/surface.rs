use std::collections::HashSet;

use archlens_types::graph::{ValueQuery, attach::Family};
use archlens_types::ts_types::{EngineEntity, EngineLimit, EngineRelation};
use indexmap::{IndexMap, IndexSet};

use crate::attach::Unmeasured;

use super::limits;
use super::schema::{Policy, QueryError, Scope};
use super::store::{Item, Store};

pub(super) use super::limits::{Coverage, is_refused, names_another};
mod diagnostics;
pub(super) use diagnostics::Diagnostics;

pub(super) trait Operation {
    fn needs_project(&self) -> bool {
        false
    }
    fn imports_batch_role(&self) -> Option<BatchRole> {
        None
    }
    fn value_query(&self) -> Option<&ValueQuery> {
        None
    }
    fn include_intrinsic_jsx(&self) -> bool {
        false
    }
    fn include_external_jsx(&self) -> bool {
        false
    }
    fn select_value_sources(&mut self, _query: &ValueQuery) {}
    fn rust_module_file(&self) -> Option<&str> {
        None
    }
    fn details_import_gaps(&self) -> bool {
        false
    }
    fn policy(&self, family: Option<Family>) -> Policy<'_>;
    fn families(&self, input: &[Item<'_>], eligible: &[String]) -> Vec<String>;
    fn evaluate<'a>(
        &self,
        cx: &Context<'_, 'a>,
        input: Option<&[Item<'a>]>,
    ) -> Result<Outcome<'a>, QueryError>;
    fn diagnose(&self, check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError>;
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum BatchRole {
    Files,
    Imports,
    Limit,
}

pub(super) struct Context<'s, 'a> {
    pub(super) store: &'s Store<'a>,
    index: usize,
    pub(super) family: Option<Family>,
    attached: &'s [(String, Family)],
    pub(super) reported: &'s [Unmeasured],
}

impl<'s, 'a> Context<'s, 'a> {
    pub(super) fn number(&self) -> usize {
        self.index + 1
    }

    pub(super) fn attached_by(&self, attribute: &str) -> Option<(&'s str, Family)> {
        self.attached.iter().find_map(|(alias, family)| {
            attribute
                .strip_prefix(alias)
                .is_some_and(|suffix| suffix.starts_with('.'))
                .then_some((alias.as_str(), *family))
        })
    }
}

pub(super) struct Outcome<'a> {
    pub(super) items: Vec<Item<'a>>,
    pub(super) walked: Vec<&'a EngineRelation>,
    pub(super) limits: Vec<EngineLimit>,
    pub(super) gaps: Vec<Unmeasured>,
}

impl<'a> Outcome<'a> {
    pub(super) fn selection(items: Vec<Item<'a>>, walked: Vec<&'a EngineRelation>) -> Self {
        Self {
            items,
            walked,
            limits: Vec::new(),
            gaps: Vec::new(),
        }
    }

    pub(super) fn measured(
        items: Vec<Item<'a>>,
        limits: Vec<EngineLimit>,
        gaps: Vec<Unmeasured>,
    ) -> Self {
        Self {
            items,
            walked: Vec::new(),
            limits,
            gaps,
        }
    }
}

#[derive(Default)]
pub(super) struct RunState {
    limits: Vec<EngineLimit>,
    gaps: Vec<Unmeasured>,
    scope: IndexSet<String>,
    declarations: Vec<String>,
    touched: IndexSet<String>,
    reverse: IndexSet<String>,
    selected: IndexMap<String, String>,
    attached: Vec<(String, Family)>,
    evidence_providers: Vec<&'static str>,
}

impl RunState {
    pub(super) fn new() -> Self {
        Self::default()
    }

    pub(super) fn context<'s, 'a>(
        &'s self,
        store: &'s Store<'a>,
        index: usize,
        family: Option<Family>,
    ) -> Context<'s, 'a> {
        Context {
            store,
            index,
            family,
            attached: &self.attached,
            reported: &self.gaps,
        }
    }

    pub(super) fn begin_step<'a>(
        &mut self,
        store: &Store<'a>,
        demand: &limits::StepDemand<'_>,
        policy: &Policy<'_>,
        input: Option<&[Item<'a>]>,
        outcome: &Outcome<'a>,
    ) -> Result<(Vec<String>, Vec<String>), QueryError> {
        let previous = limits::Previous {
            entity_providers: self.selected.values().map(String::as_str).collect(),
            paths: &self.scope,
            declarations: &self.declarations,
            providers: &self.touched,
        };
        let eligible = match demand.scope {
            Scope::ExtensionLink { role } => limits::extension_link_suppliers(
                store,
                policy.providers.as_deref(),
                role,
                &outcome.walked,
            ),
            _ => {
                limits::eligible_for(store, demand, input, &previous, policy.providers.as_deref())?
            }
        };
        self.touched.extend(eligible.iter().cloned());
        if policy.reverse {
            self.reverse.extend(eligible.iter().cloned());
        }

        let declarations = std::mem::take(&mut self.declarations);
        self.scope.extend(
            outcome
                .items
                .iter()
                .map(|entity| entity.location.file.clone()),
        );
        Ok((eligible, declarations))
    }

    pub(super) fn record_uncollected(
        &mut self,
        store: &Store<'_>,
        demand: &limits::StepDemand<'_>,
        index: usize,
        label: &str,
        eligible: &[String],
        input: &[Item<'_>],
    ) {
        if !matches!(demand.scope, Scope::Reached { .. }) || input.is_empty() {
            self.limits.extend(limits::uncollected(
                store, demand, index, label, eligible, input,
            ));
        }
    }

    pub(super) fn diagnostics<'s, 'a>(
        &'s mut self,
        store: &'s Store<'a>,
        run: StepRun<'s, 'a>,
    ) -> Diagnostics<'s, 'a> {
        Diagnostics::new(store, run, self)
    }

    pub(super) fn record_outcome(
        &mut self,
        limits: Vec<EngineLimit>,
        gaps: Vec<Unmeasured>,
        output: &[Item<'_>],
    ) {
        self.limits.extend(limits);
        self.gaps.extend(gaps);
        for entity in output {
            self.selected
                .insert(entity.id.clone(), entity.provider.clone());
        }
    }

    pub(super) fn record_history(
        &mut self,
        family: Option<Family>,
        scope: Scope<'_>,
        is_evidence: bool,
        providers: Option<&[&'static str]>,
    ) {
        if let Scope::Reached { alias } = scope
            && let Some(family) = family
        {
            self.attached.push((alias.to_string(), family));
        }
        if is_evidence && let Some(providers) = providers {
            self.evidence_providers.extend_from_slice(providers);
        }
    }

    pub(super) fn finish(
        self,
        store: &Store<'_>,
        options: limits::LimitOptions,
    ) -> (Vec<EngineLimit>, Vec<Unmeasured>) {
        let scope: Vec<&str> = self.scope.iter().map(String::as_str).collect();
        let touched: Vec<&str> = self.touched.iter().map(String::as_str).collect();
        let reverse: Vec<&str> = self.reverse.iter().map(String::as_str).collect();
        let limits = limits::collect_limits(
            store.engine(),
            &self.limits,
            &scope,
            &touched,
            &reverse,
            options,
        );
        (limits, self.gaps)
    }

    fn narrow_to_provider(&mut self, store: &Store<'_>, provider: &str) {
        let Self {
            limits,
            gaps,
            scope,
            touched,
            reverse,
            evidence_providers,
            ..
        } = self;
        let kept = |owner: &str| {
            owner.is_empty() || owner == provider || evidence_providers.contains(&owner)
        };
        limits.retain(|limit| kept(&limit.provider));
        gaps.retain(|gap| kept(&gap.provider));
        let names: Vec<&str> = store
            .engine()
            .providers()
            .iter()
            .map(|coverage| coverage.provider.as_str())
            .collect();
        for candidate in &names {
            if *candidate == provider || evidence_providers.contains(candidate) {
                continue;
            }
            touched.shift_remove(*candidate);
            reverse.shift_remove(*candidate);
            for file in store.universe(candidate) {
                let shared = names
                    .iter()
                    .any(|name| name != candidate && store.universe(name).contains(file));
                if !shared {
                    scope.shift_remove(file);
                }
            }
        }
    }
}

pub(super) struct StepRun<'s, 'a> {
    pub(super) index: usize,
    pub(super) family: Option<Family>,
    pub(super) scope: Scope<'s>,
    pub(super) operation: &'s dyn Operation,
    pub(super) label: &'s str,
    pub(super) input: Option<&'s [Item<'a>]>,
    pub(super) output: &'s [Item<'a>],
    pub(super) walked: &'s [&'a EngineRelation],
    pub(super) eligible: &'s [String],
    pub(super) previous_declarations: &'s [String],
}

pub(super) fn evidence_limit(detail: String, entity: &EngineEntity, file: &str) -> EngineLimit {
    let mut limit = limits::limit(&entity.provider, "not-collected", detail);
    limit.location = Some(limits::location(file, 1, 1));
    limit
}

pub(super) fn compared_gaps(
    cx: &Context<'_, '_>,
    attribute: &str,
    items: &[Item<'_>],
) -> Vec<(EngineLimit, Unmeasured)> {
    let source = cx.attached_by(attribute);
    let alias = source.map(|(alias, _)| alias);
    let owner = source.map(|(_, family)| family.provider);
    let known: HashSet<&str> = cx
        .reported
        .iter()
        .filter(|gap| gap.family.is_some() && Some(gap.name.as_str()) == alias)
        .flat_map(|gap| gap.ids.iter().map(String::as_str))
        .collect();
    let mut left: IndexMap<&str, Vec<String>> = IndexMap::new();
    for item in items {
        if !known.contains(item.id.as_str()) {
            let provider = owner.unwrap_or(item.provider.as_str());
            left.entry(provider).or_default().push(item.id.clone());
        }
    }
    let number = cx.number();
    left.into_iter()
        .map(|(provider, ids)| {
            let detail = format!(
                "{attribute} is unknown for {} items at step {number}, so they are left out.",
                ids.len()
            );
            let gap = Unmeasured {
                step: number,
                provider: provider.to_string(),
                family: None,
                name: attribute.to_string(),
                ids,
            };
            (limits::limit(provider, "not-collected", detail), gap)
        })
        .collect()
}
