use super::*;

pub(super) const SPEC: Spec = Spec {
    first: First::Never,
    required: false,
    evidence: Evidence::LinkRole,
};

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq)]
pub struct Args(Edge);

pub(super) fn parse(arg: Argument<'_>) -> Result<Args, QueryError> {
    Edge::parse(arg).map(Args)
}

impl Operation for Args {
    fn policy(&self, family: Option<Family>) -> Policy<'_> {
        let extension_link = self.0.kind.as_deref() == Some("extension-link");
        Policy {
            files_only: false,
            relax: Relax::SameKinds,
            hint: NARROW,
            resolution: match self.0.kind.as_deref() {
                Some(kind) if IMPORTS.contains(&kind) => Resolution::Check,
                Some(_) => Resolution::Other,
                None => Resolution::FromInput,
            },
            providers: if extension_link {
                family.map(|f| vec![f.provider])
            } else {
                None
            },
            scope: if extension_link {
                Scope::ExtensionLink {
                    role: self.0.role.as_deref(),
                }
            } else {
                Scope::Selected
            },
            reverse: false,
        }
    }

    fn families(&self, input: &[Item<'_>], _eligible: &[String]) -> Vec<String> {
        if !input.is_empty() && input.iter().all(|e| is_import_site(e)) {
            vec!["imports".into()]
        } else {
            self.0.families(&["imports"])
        }
    }

    fn evaluate<'a>(
        &self,
        cx: &Context<'_, 'a>,
        input: Option<&[Item<'a>]>,
    ) -> Result<Outcome<'a>, QueryError> {
        let store = cx.store;
        let kinds = self
            .0
            .kind
            .as_deref()
            .map_or_else(|| TARGETS.to_vec(), |kind| vec![kind]);
        let relations = input
            .unwrap_or_default()
            .iter()
            .flat_map(|entity| {
                let mut relations = store.outgoing(&entity.id, &kinds);
                if is_import_site(entity) {
                    relations.extend(
                        import_relations_for_sites(store, std::iter::once(entity_of(entity)))
                            .into_iter()
                            .filter(|r| self.0.kind.as_deref().is_none_or(|kind| r.kind == kind)),
                    );
                }
                relations
            })
            .filter(|r| matches_role(r, self.0.role.as_deref()));
        Ok(walk(relations, |r| {
            let id = r.to.as_deref()?;
            store.endpoint(r, id)
        }))
    }

    fn diagnose(&self, check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError> {
        if self.0.kind.as_deref() != Some("extension-link") {
            check.symbols();
        }
        check.coverage(Coverage::Direct, None);
        let input = check.input().unwrap_or_default();
        check.boundary(false, true, None);
        if matches!(self.0.kind.as_deref(), None | Some("calls")) {
            let refused = input
                .iter()
                .filter(|e| check.eligible().contains(&e.provider))
                .flat_map(|e| check.store.outgoing(&e.id, &["calls"]))
                .filter(|r| is_refused(r) && matches_role(r, self.0.role.as_deref()))
                .collect();
            check.refused(refused);
        }
        Ok(())
    }
}
