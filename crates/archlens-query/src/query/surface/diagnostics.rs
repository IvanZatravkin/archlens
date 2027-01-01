use archlens_types::graph::attach::Family;
use archlens_types::languages::is_declaration_file;
use archlens_types::ts_types::{EngineLimit, EngineRelation};
use indexmap::IndexSet;

use super::super::limits::{self, Selection};
use super::super::schema::Scope;
use super::super::store::{Item, Store};
use super::{Coverage, RunState, StepRun};

pub(in crate::query) struct Diagnostics<'s, 'a> {
    pub(in crate::query) store: &'s Store<'a>,
    run: StepRun<'s, 'a>,
    state: &'s mut RunState,
}

impl<'s, 'a> Diagnostics<'s, 'a> {
    pub(super) fn new(store: &'s Store<'a>, run: StepRun<'s, 'a>, state: &'s mut RunState) -> Self {
        Self { store, run, state }
    }

    pub(in crate::query) fn input(&self) -> Option<&'s [Item<'a>]> {
        self.run.input
    }

    pub(in crate::query) fn output(&self) -> &'s [Item<'a>] {
        self.run.output
    }

    pub(in crate::query) fn eligible(&self) -> &'s [String] {
        self.run.eligible
    }

    pub(in crate::query) fn previous_declarations(&self) -> &'s [String] {
        self.run.previous_declarations
    }

    pub(in crate::query) fn is_opening(&self) -> bool {
        self.run.index == 0
    }

    pub(in crate::query) fn family(&self) -> Option<Family> {
        self.run.family
    }

    pub(in crate::query) fn capture(&mut self) {
        self.state.limits.extend(limits::capture_limits(
            self.store,
            self.run.eligible,
            |_| true,
            None,
        ));
    }

    pub(in crate::query) fn capture_matching(
        &mut self,
        matches: impl Fn(&str) -> bool,
        globs: Option<&[String]>,
    ) {
        self.state.limits.extend(limits::capture_limits(
            self.store,
            self.run.eligible,
            matches,
            globs,
        ));
    }

    pub(in crate::query) fn symbols(&mut self) {
        if self.store.engine().dependency_types_off()
            && self
                .run
                .eligible
                .iter()
                .any(|provider| provider == "typescript")
        {
            let detail =
                "installed dependency types are off, so calls into packages stay unresolved";
            self.state.limits.push(limits::limit(
                "typescript",
                "dependency-types-off",
                detail.into(),
            ));
        }
    }

    pub(in crate::query) fn opening(&mut self) {
        if self.is_opening() {
            self.capture();
        }
        self.coverage(Coverage::Direct, None);
    }

    pub(in crate::query) fn coverage(&mut self, coverage: Coverage, type_only: Option<bool>) {
        let set = self.run.input.unwrap_or_default();
        let scope = self.run.scope;
        let isolated = matches!(scope, Scope::Reached { .. } | Scope::ExtensionLink { .. });
        let link = matches!(scope, Scope::ExtensionLink { .. });
        let paths: IndexSet<String> = set
            .iter()
            .chain(self.run.output.iter().filter(|_| link))
            .filter(|_| isolated)
            .map(|entity| entity.location.file.clone())
            .collect();
        let selection = Selection {
            entity_ids: self
                .state
                .selected
                .keys()
                .filter(|_| !isolated)
                .map(String::as_str)
                .chain(set.iter().map(|entity| entity.id.as_str()))
                .chain(self.run.output.iter().map(|entity| entity.id.as_str()))
                .collect(),
            declarations: self.run.previous_declarations,
            traversed: self.run.walked,
            type_only,
            paths: if isolated { &paths } else { &self.state.scope },
            scoped: !self.is_opening() || matches!(scope, Scope::Paths { .. }),
        };
        let families = if let Some(family) = self.run.family {
            vec![family.kind.into()]
        } else {
            match scope {
                Scope::Extensions(_) if self.is_opening() => {
                    let mut families = IndexSet::new();
                    for provider in self.run.eligible {
                        families.extend(limits::extension_families(self.store, provider));
                    }
                    families.into_iter().collect()
                }
                Scope::ExtensionLink { role } => {
                    let mut families = IndexSet::new();
                    for provider in self.run.eligible {
                        families
                            .extend(limits::extension_link_families(self.store, provider, role));
                    }
                    families.into_iter().collect()
                }
                _ => self.run.operation.families(set, self.run.eligible),
            }
        };
        self.state.limits.extend(limits::family_limits(
            self.store,
            &families,
            self.run.eligible,
            set,
            self.run.output,
            &selection,
            coverage,
        ));
    }

    pub(in crate::query) fn coverage_without_declaration_import_gaps(
        &mut self,
        coverage: Coverage,
        type_only: Option<bool>,
    ) {
        // Cycle coverage asks only for imports, which declaration files cannot contribute at runtime.
        let start = self.state.limits.len();
        self.coverage(coverage, type_only);
        let added = self.state.limits.split_off(start);
        self.state.limits.extend(added.into_iter().filter(|limit| {
            !(limit.provider == "typescript"
                && limit.relation.as_deref() == Some("imports")
                && limit.kind == "not-collected"
                && limit
                    .location
                    .as_ref()
                    .is_some_and(|location| is_declaration_file(&location.file)))
        }));
    }

    pub(in crate::query) fn boundary(
        &mut self,
        include_output: bool,
        symbols_only: bool,
        type_only: Option<bool>,
    ) {
        let output = if include_output { self.run.output } else { &[] };
        self.state.limits.extend(limits::boundary_limits(
            self.store,
            self.run.input.unwrap_or_default(),
            output,
            symbols_only,
            type_only,
        ));
    }

    pub(in crate::query) fn refused(&mut self, relations: Vec<&EngineRelation>) {
        self.state
            .limits
            .extend(self.run.eligible.iter().filter_map(|provider| {
                limits::refused_limit(
                    self.store,
                    provider,
                    self.run.index,
                    self.run.label,
                    &relations,
                )
            }));
    }

    pub(in crate::query) fn record_limit(&mut self, limit: EngineLimit) {
        self.state.limits.push(limit);
    }

    pub(in crate::query) fn record_limits(
        &mut self,
        limits: impl IntoIterator<Item = EngineLimit>,
    ) {
        self.state.limits.extend(limits);
    }

    pub(in crate::query) fn add_scope_file(&mut self, file: String) {
        self.state.scope.insert(file);
    }

    pub(in crate::query) fn add_declaration_file(&mut self, file: String) {
        self.state.declarations.push(file);
    }

    pub(in crate::query) fn preserve_declarations(&mut self) {
        self.state.declarations = self.run.previous_declarations.to_vec();
    }

    pub(in crate::query) fn narrow_to_provider(&mut self, provider: &str) {
        self.state.narrow_to_provider(self.store, provider);
    }
}
