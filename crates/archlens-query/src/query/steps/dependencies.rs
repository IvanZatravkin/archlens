use super::*;

pub(super) const SPEC: Spec = Spec {
    first: First::Never,
    required: false,
    evidence: Evidence::None,
};

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq)]
pub struct Args {
    external: Option<bool>,
}

pub(super) fn parse(arg: Argument<'_>) -> Result<Args, QueryError> {
    arg.check(|value| Kind::Shape(&[("external", Kind::Flag)]).accepts(value))?;
    Ok(Args {
        external: arg.flag("external"),
    })
}

impl Operation for Args {
    fn policy(&self, _family: Option<Family>) -> Policy<'_> {
        Policy {
            files_only: false,
            relax: Relax::SameKinds,
            hint: NARROW,
            resolution: Resolution::Other,
            providers: None,
            scope: Scope::OpeningProvider("rust"),
            reverse: false,
        }
    }

    fn families(&self, _input: &[Item<'_>], _eligible: &[String]) -> Vec<String> {
        vec!["dependencies".into()]
    }

    fn evaluate<'a>(
        &self,
        cx: &Context<'_, 'a>,
        input: Option<&[Item<'a>]>,
    ) -> Result<Outcome<'a>, QueryError> {
        let store = cx.store;
        let is_crate = |e: &EngineEntity| e.subkind.as_deref() == Some("crate");
        let crates: Vec<&str> = match input {
            None => store
                .of_kind("package")
                .iter()
                .filter(|e| is_crate(e))
                .map(|e| e.id.as_str())
                .collect(),
            Some(input) => input
                .iter()
                .filter_map(|e| {
                    if e.kind == "package" {
                        return is_crate(e).then(|| e.id.as_str());
                    }
                    let id = attr(&e.attrs, "crateId")?.as_str()?;
                    store.get(id).map(|found| found.id.as_str())
                })
                .collect(),
        };
        let relations = crates
            .into_iter()
            .flat_map(|id| store.outgoing(id, &["crate-dependency"]))
            .filter(|relation| is_external(relation) == (self.external == Some(true)));
        Ok(walk(relations, |r| store.get(r.to.as_deref()?)))
    }

    fn diagnose(&self, check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError> {
        check.coverage(Coverage::Direct, None);
        Ok(())
    }
}
