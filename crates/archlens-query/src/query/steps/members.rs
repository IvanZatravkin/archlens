use super::*;

pub(super) const SPEC: Spec = Spec {
    first: First::Any,
    required: false,
    evidence: Evidence::None,
};

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq)]
pub struct Args {
    name: Option<String>,
}

pub(super) fn parse(arg: Argument<'_>) -> Result<Args, QueryError> {
    arg.check(|v| Kind::Shape(&[("name", Kind::Text)]).accepts(v))?;
    Ok(Args {
        name: arg.text("name"),
    })
}

impl Operation for Args {
    fn policy(&self, _family: Option<Family>) -> Policy<'_> {
        Policy {
            files_only: false,
            relax: Relax::Anywhere,
            hint: NARROW,
            resolution: Resolution::Other,
            providers: None,
            scope: Scope::Selected,
            reverse: false,
        }
    }

    fn families(&self, _input: &[Item<'_>], _eligible: &[String]) -> Vec<String> {
        vec!["member".into()]
    }

    fn evaluate<'a>(
        &self,
        cx: &Context<'_, 'a>,
        input: Option<&[Item<'a>]>,
    ) -> Result<Outcome<'a>, QueryError> {
        let store = cx.store;
        let items = borrowed(held(store, input, "member").into_iter().filter(|e| {
            self.name
                .as_deref()
                .is_none_or(|name| e.name.as_deref() == Some(name))
        }));
        Ok(Outcome::selection(ordered(items), Vec::new()))
    }

    fn diagnose(&self, check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError> {
        if check.is_opening() {
            check.capture();
        }
        check.coverage(Coverage::InputSubjects("go"), None);
        Ok(())
    }
}
