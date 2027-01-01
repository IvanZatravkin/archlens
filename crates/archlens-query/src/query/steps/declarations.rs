use super::*;

pub(super) const SPEC: Spec = Spec {
    first: First::Any,
    required: false,
    evidence: Evidence::None,
};

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq)]
pub struct Args {
    exported: Option<bool>,
    kind: Option<String>,
    name: Option<String>,
    qualified_name: Option<String>,
}

pub(super) fn parse(arg: Argument<'_>) -> Result<Args, QueryError> {
    arg.check(|value| {
        Kind::Shape(&[
            ("exported", Kind::Flag),
            ("kind", Kind::Text),
            ("name", Kind::Text),
            ("qualifiedName", Kind::Text),
        ])
        .accepts(value)
    })?;
    Ok(Args {
        exported: arg.flag("exported"),
        kind: arg.text("kind"),
        name: arg.text("name"),
        qualified_name: arg.text("qualifiedName"),
    })
}

impl Operation for Args {
    fn policy(&self, _family: Option<Family>) -> Policy<'_> {
        Policy {
            files_only: false,
            relax: Relax::Anywhere,
            hint: "Narrow with files(...) or qualifiedName.",
            resolution: Resolution::Other,
            providers: None,
            scope: Scope::Selected,
            reverse: false,
        }
    }

    fn families(&self, _input: &[Item<'_>], _eligible: &[String]) -> Vec<String> {
        let mut families = vec!["declaration".into()];
        if self.exported.is_some() {
            families.push("declaration:exported".into());
        }
        families
    }

    fn evaluate<'a>(
        &self,
        cx: &Context<'_, 'a>,
        input: Option<&[Item<'a>]>,
    ) -> Result<Outcome<'a>, QueryError> {
        let store = cx.store;
        let items = borrowed(held(store, input, "declaration").into_iter().filter(|e| {
            self.kind
                .as_deref()
                .is_none_or(|kind| e.subkind.as_deref() == Some(kind))
                && self
                    .name
                    .as_deref()
                    .is_none_or(|name| e.name.as_deref() == Some(name))
                && self.qualified_name.as_deref().is_none_or(|name| {
                    e.qualified_name.as_deref().or(e.name.as_deref()) == Some(name)
                })
                && self
                    .exported
                    .is_none_or(|exported| e.exported == Some(exported))
        }));
        Ok(Outcome::selection(ordered(items), Vec::new()))
    }

    fn diagnose(&self, check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError> {
        check.opening();
        Ok(())
    }
}
