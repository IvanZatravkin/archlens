use archlens_types::{graph::ValueQuery, languages::Language};

mod attach;
mod container;
mod cycles;
mod declarations;
mod dependencies;
mod extensions;
mod files;
mod heritage;
mod imported_by;
mod imports;
mod join;
mod limit;
mod links;
mod list_entries;
mod members;
mod order_by;
mod packages;
mod provider;
mod reachable;
mod repository_files;
mod sites;
mod sources;
mod targets;
mod text;
mod value_exports;
mod r#where;

steps! {
    files Files "files",
    repository_files RepositoryFiles "repositoryFiles",
    packages Packages "packages",
    declarations Declarations "declarations",
    value_exports ValueExports "valueExports",
    list_entries ListEntries "listEntries",
    extensions Extensions "extensions",
    members Members "members",
    sites Sites "sites",
    targets Targets "targets",
    sources Sources "sources",
    imports Imports "imports",
    links Links "links",
    imported_by ImportedBy "importedBy",
    reachable Reachable "reachable",
    cycles Cycles "cycles",
    heritage Heritage "heritage",
    container Container "container",
    dependencies Dependencies "dependencies",
    r#where Where "where",
    attach Attach "attach",
    provider Provider "provider",
    join Join "join",
    order_by OrderBy "orderBy",
    text Text "text",
    limit Limit "limit",
}

const VALUE_SPEC: Spec = Spec {
    first: First::Never,
    required: true,
    evidence: Evidence::None,
};

impl Operation for ValueQuery {
    fn value_query(&self) -> Option<&ValueQuery> {
        Some(self)
    }

    fn needs_project(&self) -> bool {
        true
    }

    fn details_import_gaps(&self) -> bool {
        self.language() == Language::TypeScript
    }

    fn policy(&self, _family: Option<Family>) -> Policy<'_> {
        Policy {
            files_only: false,
            relax: Relax::Nothing,
            hint: NARROW,
            resolution: Resolution::Other,
            providers: Some(vec![self.language().entry().id]),
            scope: Scope::Selected,
            reverse: false,
        }
    }

    fn families(&self, _input: &[Item<'_>], _eligible: &[String]) -> Vec<String> {
        if *self == ValueQuery::RustModules {
            Vec::new()
        } else {
            vec!["module".into()]
        }
    }

    fn evaluate<'a>(
        &self,
        cx: &Context<'_, 'a>,
        input: Option<&[Item<'a>]>,
    ) -> Result<Outcome<'a>, QueryError> {
        let mut items = Vec::new();
        let mut gaps = Vec::new();
        let files = input.unwrap_or_default();
        let provider = self.language().entry();
        if files.is_empty() {
            gaps.push(limits::limit(
                provider.id,
                "not-collected",
                "No source file selected for value analysis".into(),
            ));
        }
        for module in files {
            let file = &module.location.file;
            if let Some(facts) = cx.store.engine().value_facts(self, file) {
                items.extend(facts.items.iter().map(Cow::Borrowed));
                gaps.extend_from_slice(&facts.limits);
            } else {
                let mut gap = limits::limit(
                    provider.id,
                    "not-collected",
                    format!("No {} value evidence for {file}", provider.display_name),
                );
                gap.location = Some(module.location.clone());
                gaps.push(gap);
            }
        }
        Ok(Outcome::measured(items, gaps, Vec::new()))
    }

    fn diagnose(&self, check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError> {
        check.coverage(Coverage::Direct, None);
        Ok(())
    }
}
