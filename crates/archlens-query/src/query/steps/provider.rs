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
    arg.check(Value::is_string)?;
    Ok(Args(arg.required().as_str().expect("string").into()))
}

impl Operation for Args {
    fn policy(&self, _family: Option<Family>) -> Policy<'_> {
        Policy {
            files_only: true,
            relax: Relax::SameKinds,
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
            .filter(|e| e.provider == self.0)
            .cloned()
            .collect();
        Ok(Outcome::selection(items, Vec::new()))
    }

    fn diagnose(&self, check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError> {
        let provider = self.0.as_str();
        if provider == "typescript" {
            check.preserve_declarations();
        }
        let store = check.store;
        if store.coverage(provider).is_some() {
            check.narrow_to_provider(provider);
        }
        Ok(())
    }
}
