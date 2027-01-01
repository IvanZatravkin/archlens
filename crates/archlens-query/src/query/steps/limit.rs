use super::*;

pub(super) const SPEC: Spec = Spec {
    first: First::Never,
    required: true,
    evidence: Evidence::None,
};

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq)]
pub struct Args(usize);

pub(super) fn parse(arg: Argument<'_>) -> Result<Args, QueryError> {
    arg.check(|value| {
        value.as_f64().is_some_and(|count| {
            count.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&count)
        })
    })?;
    Ok(Args(arg.required().as_f64().expect("integer") as usize))
}

impl Operation for Args {
    fn imports_batch_role(&self) -> Option<BatchRole> {
        Some(BatchRole::Limit)
    }

    fn policy(&self, _family: Option<Family>) -> Policy<'_> {
        Policy {
            files_only: true,
            relax: Relax::Nothing,
            hint: NARROW,
            resolution: Resolution::Preserve,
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
        _cx: &Context<'_, 'a>,
        input: Option<&[Item<'a>]>,
    ) -> Result<Outcome<'a>, QueryError> {
        let items = input
            .unwrap_or_default()
            .iter()
            .take(self.0)
            .cloned()
            .collect();
        Ok(Outcome::selection(items, Vec::new()))
    }

    fn diagnose(&self, _check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError> {
        Ok(())
    }
}
