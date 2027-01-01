use super::*;

const NATIVE_PROVIDER: &str = "rust";

pub(super) const SPEC: Spec = Spec {
    first: First::Any,
    required: false,
    evidence: Evidence::OrNative(native_provider),
};

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq)]
pub struct Args {
    name: Option<String>,
    kind: Option<String>,
}

pub(super) fn parse(arg: Argument<'_>) -> Result<Args, QueryError> {
    arg.check(|v| Kind::Shape(&[("name", Kind::Text), ("kind", Kind::Text)]).accepts(v))?;
    Ok(Args {
        name: arg.text("name"),
        kind: arg.text("kind"),
    })
}

impl Operation for Args {
    fn policy(&self, family: Option<Family>) -> Policy<'_> {
        Policy {
            files_only: family.is_some_and(|f| f.key == JoinKey::File),
            relax: Relax::Anywhere,
            hint: NARROW,
            resolution: Resolution::Other,
            providers: family
                .map(|f| f.provider)
                .or_else(|| self.kind.as_deref().and_then(native_provider))
                .map(|owner| vec![owner]),
            scope: if self.kind.is_none() {
                Scope::Extensions(NATIVE_PROVIDER)
            } else {
                Scope::Selected
            },
            reverse: false,
        }
    }

    fn families(&self, _input: &[Item<'_>], _eligible: &[String]) -> Vec<String> {
        scoped("extension", self.kind.as_deref())
    }

    fn evaluate<'a>(
        &self,
        cx: &Context<'_, 'a>,
        input: Option<&[Item<'a>]>,
    ) -> Result<Outcome<'a>, QueryError> {
        let store = cx.store;
        let items = borrowed(held(store, input, "extension").into_iter().filter(|e| {
            self.name
                .as_deref()
                .is_none_or(|name| e.name.as_deref() == Some(name))
                && self
                    .kind
                    .as_deref()
                    .is_none_or(|kind| e.subkind.as_deref() == Some(kind))
        }));
        Ok(Outcome::selection(ordered(items), Vec::new()))
    }

    fn diagnose(&self, check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError> {
        check.coverage(Coverage::Direct, None);
        if let Some(evidence) = check.family()
            && !check
                .store
                .engine()
                .providers()
                .iter()
                .any(|p| p.collected.contains(evidence.kind))
        {
            check.record_limit(limits::limit(
                evidence.provider,
                "not-collected",
                format!(
                    "No provider collected {} evidence, so an empty answer would not mean none exist.",
                    evidence.kind
                ),
            ));
        }
        Ok(())
    }
}

fn native_provider(kind: &str) -> Option<&'static str> {
    (kind == "cargo-lint").then_some(NATIVE_PROVIDER)
}
