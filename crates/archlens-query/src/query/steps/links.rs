use super::*;
use serde_json::json;

pub(super) const SPEC: Spec = Spec {
    first: First::Never,
    required: false,
    evidence: Evidence::None,
};

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq)]
pub struct Args;

pub(super) fn parse(arg: Argument<'_>) -> Result<Args, QueryError> {
    arg.check(|_| false)?;
    Ok(Args)
}

impl Operation for Args {
    fn needs_project(&self) -> bool {
        true
    }

    fn imports_batch_role(&self) -> Option<BatchRole> {
        Some(BatchRole::Imports)
    }

    fn details_import_gaps(&self) -> bool {
        true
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
        let modules = modules_of(store, entities().filter(|entity| !is_import_site(entity)));
        let sites =
            import_relations_for_sites(store, entities().filter(|entity| is_import_site(entity)));
        let relations: Vec<_> = modules
            .iter()
            .flat_map(|module| module_edges(store, module, false))
            .chain(sites)
            .collect();
        let items = relations
            .iter()
            .copied()
            .filter(|relation| {
                relation.resolved
                    && relation
                        .site
                        .as_deref()
                        .is_none_or(|site| store.engine().uncertain_import_site(site).is_none())
            })
            .filter_map(|relation| link(store, relation))
            .map(Cow::Owned)
            .collect();
        let gaps = relations
            .iter()
            .filter_map(|relation| {
                let site = relation
                    .site
                    .as_deref()
                    .and_then(|id| store.engine().uncertain_import_site(id))?;
                site.detailed_only
                    .then(|| super::super::limits::detailed_import_limit(relation, site, false))
                    .flatten()
            })
            .collect();
        let mut outcome = Outcome::selection(ordered(items), relations);
        outcome.limits = gaps;
        Ok(outcome)
    }

    fn diagnose(&self, check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError> {
        check.coverage(Coverage::Direct, None);
        check.boundary(false, false, None);
        Ok(())
    }
}

fn link(store: &Store<'_>, relation: &EngineRelation) -> Option<EngineEntity> {
    let specifier = attr(&relation.attrs, "specifier")
        .and_then(Value::as_str)
        .or(relation.to_text.as_deref())?;
    let external = is_external(relation);
    let target = (!external)
        .then(|| {
            relation
                .to
                .as_deref()
                .and_then(|id| store.get(id))
                .and_then(|entity| store.module_of(entity))
                .map(|module| module.location.file.clone())
                .or_else(|| {
                    attr(&relation.attrs, "targetFile")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .or_else(|| relation.to_text.clone())
        })
        .flatten();
    let names_only_types = attr(&relation.attrs, "typeOnly") == Some(&Value::Bool(true));
    let type_only = !import_matches(relation, Some(false), Some(external));
    let subkind = attr(&relation.attrs, "importKind")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| Some(relation.kind.clone()));
    let mut attrs = json!({
        "target": target,
        "external": external,
        "typeOnly": type_only,
        "namesOnlyTypes": names_only_types,
    });
    if let Some(route) = attr(&relation.attrs, "inferredFrom") {
        attrs["inferredFrom"] = route.clone();
    }
    Some(EngineEntity {
        id: format!(
            "query:link:v1:{}",
            json!([
                relation.provider.as_str(),
                relation.from.as_str(),
                relation.site.as_deref(),
                &relation.location,
                specifier,
                target.as_deref(),
                external,
                type_only
            ])
        ),
        kind: "link".into(),
        subkind,
        provider: "query".into(),
        name: Some(specifier.to_string()),
        qualified_name: None,
        exported: None,
        location: relation.location.clone(),
        certainty: relation.certainty.clone(),
        text: None,
        attrs: Some(attrs),
    })
}
