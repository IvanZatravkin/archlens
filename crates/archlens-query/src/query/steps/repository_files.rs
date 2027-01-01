use super::*;

pub(super) const SPEC: Spec = Spec {
    first: First::Only,
    required: false,
    evidence: Evidence::None,
};

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq)]
pub struct Args(Option<String>);

pub(super) fn parse(arg: Argument<'_>) -> Result<Args, QueryError> {
    arg.check(Value::is_string)?;
    Ok(Args(arg.value.and_then(Value::as_str).map(str::to_string)))
}

impl Operation for Args {
    fn policy(&self, _family: Option<Family>) -> Policy<'_> {
        Policy {
            files_only: true,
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
        _input: Option<&[Item<'a>]>,
    ) -> Result<Outcome<'a>, QueryError> {
        let store = cx.store;
        let pattern = self.0.as_deref().map(glob).transpose()?;
        let items = borrowed(
            store
                .engine()
                .repository_files()
                .unwrap_or_default()
                .iter()
                .filter(|file| {
                    pattern
                        .as_ref()
                        .is_none_or(|p| p.is_match(&file.location.file))
                }),
        );
        Ok(Outcome::selection(ordered(items), Vec::new()))
    }

    fn diagnose(&self, check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError> {
        check.record_limits(inventory_limits(check.store, self.0.as_deref())?);
        Ok(())
    }
}

fn inventory_limits(
    store: &Store<'_>,
    pattern: Option<&str>,
) -> Result<Vec<EngineLimit>, QueryError> {
    if store.engine().repository_files().is_none() {
        let detail = "this run has no file listing, so repository files are unknown";
        return Ok(vec![limits::limit(
            "repository",
            "not-collected",
            detail.into(),
        )]);
    }
    let pattern = pattern.map(glob).transpose()?;
    Ok(store
        .engine()
        .read_limits(None)
        .filter(|limit| {
            limit.kind == "uncaptured"
                && limit.path_kind.as_deref() == Some("symlink")
                && limit
                    .location
                    .as_ref()
                    .is_some_and(|at| pattern.as_ref().is_none_or(|p| p.is_match(&at.file)))
        })
        .cloned()
        .collect())
}
