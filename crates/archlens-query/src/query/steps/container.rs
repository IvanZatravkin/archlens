use super::*;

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
        Vec::new()
    }

    fn evaluate<'a>(
        &self,
        cx: &Context<'_, 'a>,
        input: Option<&[Item<'a>]>,
    ) -> Result<Outcome<'a>, QueryError> {
        let store = cx.store;
        let items = borrowed(input.unwrap_or_default().iter().filter_map(|entity| {
            let parent = store.incoming(&entity.id, &["contains"]);
            store.get(&parent.first()?.from)
        }));
        Ok(Outcome::selection(ordered(items), Vec::new()))
    }

    fn diagnose(&self, _check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError> {
        Ok(())
    }
}
