use super::*;

pub(super) const SPEC: Spec = Spec {
    first: First::Never,
    required: true,
    evidence: Evidence::Registered,
};

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq)]
pub struct Args {
    alias: String,
    table: Option<String>,
}

pub(super) fn parse(arg: Argument<'_>) -> Result<Args, QueryError> {
    arg.check(|value| {
        Kind::Shape(&[
            ("kind", Kind::Text),
            ("as", Kind::Text),
            ("table", Kind::Text),
        ])
        .accepts(value)
            && value
                .get("kind")
                .and_then(Value::as_str)
                .is_some_and(|kind| !is_blank(kind))
            && value
                .get("as")
                .and_then(Value::as_str)
                .is_some_and(|name| !is_blank(name))
            && value
                .get("table")
                .is_none_or(|table| table.as_str().is_some_and(|name| !is_blank(name)))
    })?;
    Ok(Args {
        alias: arg.text("as").expect("alias"),
        table: arg.text("table"),
    })
}

impl Operation for Args {
    fn policy(&self, family: Option<Family>) -> Policy<'_> {
        Policy {
            files_only: family.is_some_and(|f| f.key == JoinKey::File),
            relax: Relax::Nothing,
            hint: NARROW,
            resolution: Resolution::Preserve,
            providers: family.map(|f| vec![f.provider]),
            scope: Scope::Reached { alias: &self.alias },
            reverse: false,
        }
    }

    fn families(&self, _input: &[Item<'_>], _eligible: &[String]) -> Vec<String> {
        Vec::new()
    }

    /// A row contributes its attributes only if its key is unique and every name is free.
    fn evaluate<'a>(
        &self,
        cx: &Context<'_, 'a>,
        input: Option<&[Item<'a>]>,
    ) -> Result<Outcome<'a>, QueryError> {
        let store = cx.store;
        let family = cx.family.expect("validated attach");
        let number = cx.number();
        let mut input = input.unwrap_or_default().to_vec();
        let alias = self.alias.as_str();
        let mut rows: HashMap<&str, Vec<&EngineEntity>> = HashMap::new();
        for row in store.of_kind("extension") {
            if row.provider == family.provider
                && row.subkind.as_deref() == Some(family.kind)
                && self
                    .table
                    .as_deref()
                    .is_none_or(|table| row.name.as_deref() == Some(table))
                && let Some(key) = row
                    .attrs
                    .as_ref()
                    .and_then(|attrs| attrs.get("joinKey"))
                    .and_then(Value::as_str)
            {
                rows.entry(key).or_default().push(row);
            }
        }
        let total = input.len();
        let mut ids = Vec::new();
        let [mut missing, mut several, mut taken] = [0_usize; 3];
        for item in &mut input {
            let key = match family.key {
                JoinKey::EntityId => &item.id,
                JoinKey::File => &item.location.file,
            };
            let row = match rows.get(key.as_str()).map(Vec::as_slice) {
                Some([row]) => row,
                found => {
                    *(if found.is_some() {
                        &mut several
                    } else {
                        &mut missing
                    }) += 1;
                    ids.push(item.id.clone());
                    continue;
                }
            };
            let mut attrs = item
                .attrs
                .as_ref()
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let mut overwrites = false;
            let measured = row.attrs.as_ref().and_then(Value::as_object);
            for (name, value) in measured.into_iter().flatten() {
                if name != "joinKey" {
                    overwrites |= attrs
                        .insert(format!("{alias}.{name}"), value.clone())
                        .is_some();
                }
            }
            if overwrites {
                taken += 1;
                ids.push(item.id.clone());
            } else {
                item.to_mut().attrs = Some(Value::Object(attrs));
            }
        }
        if ids.is_empty() {
            return Ok(Outcome::measured(input, Vec::new(), Vec::new()));
        }
        let reasons: Vec<String> = [
            (missing, "without a row"),
            (several, "with several rows"),
            (taken, "with a value already set"),
        ]
        .into_iter()
        .filter(|(count, _)| *count > 0)
        .map(|(count, why)| format!("{count} {why}"))
        .collect();
        let collected = store
            .coverage(family.provider)
            .is_some_and(|coverage| coverage.collected.contains(family.kind));
        let selector = self.table.as_deref().map_or_else(
            || family.kind.to_string(),
            |table| format!("{} {table}", family.kind),
        );
        let detail = if collected {
            format!(
                "{alias} ({selector}) is unknown for {} of {total} items at step {number}: {}.",
                ids.len(),
                reasons.join(", ")
            )
        } else {
            format!(
                "{} collects no {} facts, so {alias} is unknown for {} of {total} items at step {number}.",
                family.provider,
                family.kind,
                ids.len()
            )
        };
        let gap = Unmeasured {
            step: number,
            provider: family.provider.into(),
            family: Some(family.kind.into()),
            name: alias.into(),
            ids,
        };
        let limit = limits::limit(family.provider, "not-collected", detail);
        Ok(Outcome::measured(input, vec![limit], vec![gap]))
    }

    fn diagnose(&self, check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError> {
        check.coverage(Coverage::Direct, None);
        Ok(())
    }
}
