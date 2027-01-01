use super::*;

pub(super) const SPEC: Spec = Spec {
    first: First::Never,
    required: false,
    evidence: Evidence::None,
};

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq)]
pub struct Args(ImportFilter);

pub(super) fn parse(arg: Argument<'_>) -> Result<Args, QueryError> {
    ImportFilter::parse(arg).map(Args)
}

impl Operation for Args {
    fn imports_batch_role(&self) -> Option<BatchRole> {
        Some(BatchRole::Imports)
    }

    fn policy(&self, _family: Option<Family>) -> Policy<'_> {
        Policy {
            files_only: false,
            relax: Relax::SameKinds,
            hint: NARROW,
            resolution: Resolution::Check,
            providers: None,
            scope: Scope::Selected,
            reverse: false,
        }
    }

    fn families(&self, _input: &[Item<'_>], _eligible: &[String]) -> Vec<String> {
        vec!["imports".into()]
    }

    fn evaluate<'a>(
        &self,
        cx: &Context<'_, 'a>,
        input: Option<&[Item<'a>]>,
    ) -> Result<Outcome<'a>, QueryError> {
        let store = cx.store;
        let entities = || input.unwrap_or_default().iter().map(entity_of);
        let modules = modules_of(store, entities().filter(|e| !is_import_site(e)));
        let sites = import_relations_for_sites(store, entities().filter(|e| is_import_site(e)));
        let relations = modules
            .iter()
            .flat_map(|m| module_edges(store, m, false))
            .chain(sites)
            .filter(|r| import_matches(r, self.0.type_only, self.0.external));
        Ok(walk(relations, |r| import_end(store, r, false)))
    }

    fn diagnose(&self, check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError> {
        check.coverage(Coverage::Direct, self.0.type_only);
        if self.0.external != Some(true) {
            check.boundary(false, false, self.0.type_only);
        }
        Ok(())
    }
}
