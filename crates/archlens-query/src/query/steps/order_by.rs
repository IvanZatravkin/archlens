use super::*;

pub(super) const SPEC: Spec = Spec {
    first: First::Never,
    required: true,
    evidence: Evidence::None,
};

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq)]
pub struct Args {
    attr: String,
    ascending: bool,
}

pub(super) fn parse(arg: Argument<'_>) -> Result<Args, QueryError> {
    arg.check(|value| {
        Kind::Shape(&[
            ("attr", Kind::Text),
            ("direction", Kind::OneOf(&["asc", "desc"])),
        ])
        .accepts(value)
            && value
                .get("attr")
                .and_then(Value::as_str)
                .is_some_and(|attr| !is_blank(attr))
            && value.get("direction").is_some()
    })?;
    Ok(Args {
        attr: arg.text("attr").expect("attr"),
        ascending: arg.required()["direction"] == "asc",
    })
}

impl Operation for Args {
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
        cx: &Context<'_, 'a>,
        input: Option<&[Item<'a>]>,
    ) -> Result<Outcome<'a>, QueryError> {
        let name = self.attr.as_str();
        let ascending = self.ascending;
        let input = input.unwrap_or_default().iter().cloned();
        let mut ranked = Vec::new();
        let mut items = Vec::new();
        for entity in input {
            match attr(&entity.attrs, name).and_then(Value::as_f64) {
                Some(value) => ranked.push((value, entity)),
                None => items.push(entity),
            }
        }
        ranked.sort_by(|(x, a), (y, b)| {
            let delta = x.partial_cmp(y).unwrap_or(Ordering::Equal);
            (if ascending { delta } else { delta.reverse() })
                .then_with(|| utf16_cmp(&a.location.file, &b.location.file))
                .then(a.location.line.cmp(&b.location.line))
                .then(a.location.column.cmp(&b.location.column))
                .then_with(|| utf16_cmp(&a.id, &b.id))
        });
        let mut limits = Vec::new();
        let mut gaps = Vec::new();
        if !items.is_empty() {
            let ordinary = cx.attached_by(name).is_none();
            if ordinary {
                // An attribute no `attach` named is reported as arch-engine does.
                limits.extend(items.iter().map(|entity| {
                    let detail = format!(
                        "Cannot rank {}: {name} is unknown or not finite.",
                        entity.id
                    );
                    evidence_limit(detail, entity, &entity.location.file)
                }));
            }
            for (limit, gap) in compared_gaps(cx, name, &items) {
                if !ordinary {
                    limits.push(limit);
                }
                gaps.push(gap);
            }
        }
        Ok(Outcome::measured(
            ranked.into_iter().map(|(_, e)| e).collect(),
            limits,
            gaps,
        ))
    }

    fn diagnose(&self, _check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError> {
        Ok(())
    }
}
