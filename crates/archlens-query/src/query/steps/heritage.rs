use super::*;

pub(super) const SPEC: Spec = Spec {
    first: First::Never,
    required: true,
    evidence: Evidence::None,
};

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq)]
pub struct Args(String);

pub(super) fn parse(arg: Argument<'_>) -> Result<Args, QueryError> {
    arg.check(|value| Kind::OneOf(&["extends", "implements"]).accepts(value))?;
    Ok(Args(arg.required().as_str().expect("heritage").into()))
}

impl Operation for Args {
    fn policy(&self, _family: Option<Family>) -> Policy<'_> {
        Policy {
            files_only: false,
            relax: Relax::SameKinds,
            hint: NARROW,
            resolution: Resolution::Other,
            providers: None,
            scope: Scope::Selected,
            reverse: false,
        }
    }

    fn families(&self, _input: &[Item<'_>], _eligible: &[String]) -> Vec<String> {
        vec!["heritage".into()]
    }

    fn evaluate<'a>(
        &self,
        cx: &Context<'_, 'a>,
        input: Option<&[Item<'a>]>,
    ) -> Result<Outcome<'a>, QueryError> {
        let relations = input
            .unwrap_or_default()
            .iter()
            .flat_map(|entity| cx.store.outgoing(&entity.id, &["heritage"]))
            .filter(|r| {
                attr(&r.attrs, "heritage").and_then(Value::as_str) == Some(self.0.as_str())
            });
        Ok(walk(relations, |r| cx.store.get(r.to.as_deref()?)))
    }

    fn diagnose(&self, check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError> {
        check.coverage(Coverage::Direct, None);
        Ok(())
    }
}
