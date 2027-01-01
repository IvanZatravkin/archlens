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
    arg.check(|value| Kind::OneOf(&["declaration", "head-file"]).accepts(value))?;
    Ok(Args(arg.required().as_str().expect("join kind").into()))
}

impl Operation for Args {
    fn policy(&self, _family: Option<Family>) -> Policy<'_> {
        Policy {
            files_only: self.0 == "head-file",
            relax: Relax::Nothing,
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
        let kind = self.0.as_str();
        let mut left: IndexMap<String, Vec<Item<'a>>> = IndexMap::new();
        let mut found = Vec::new();
        for entity in input.unwrap_or_default() {
            match attr(&entity.attrs, "joinKey").and_then(Value::as_str) {
                Some(key) if !key.is_empty() => {
                    left.entry(key.into()).or_default().push(entity.clone())
                }
                _ => {
                    let detail = format!("Evidence row {} has no valid joinKey.", entity.id);
                    found.push(evidence_limit(detail, entity, &entity.location.file));
                }
            }
        }
        let mut right: HashMap<&str, Vec<&EngineEntity>> = HashMap::new();
        for entity in candidates(store, kind) {
            let key = if kind == "declaration" {
                &entity.id
            } else {
                &entity.location.file
            };
            if left.contains_key(key) {
                right.entry(key).or_default().push(entity);
            }
        }
        let mut joined = Vec::new();
        for (key, rows) in &left {
            let matches = right.get(key.as_str()).map_or(&[][..], Vec::as_slice);
            let evidence = &rows[0];
            let refuse = |detail: String, file: &str| evidence_limit(detail, evidence, file);
            let file = evidence.location.file.as_str();
            if rows.len() != 1 {
                let detail = format!(
                    "Join key {key} is ambiguous on the evidence side ({} rows).",
                    rows.len()
                );
                found.push(refuse(detail, file));
                continue;
            }
            if matches.len() > 1 {
                let detail = format!(
                    "Join key {key} is ambiguous in the {kind} population ({} rows).",
                    matches.len()
                );
                found.push(refuse(detail, file));
                continue;
            }
            let Some(subject) = matches.first() else {
                found.push(refuse(
                    format!("Join key {key} has no matching {kind}."),
                    file,
                ));
                continue;
            };
            let mut attrs = subject
                .attrs
                .as_ref()
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let additions = evidence.attrs.as_ref().and_then(Value::as_object);
            let mut conflict = false;
            for (name, value) in additions.into_iter().flatten() {
                if name == "joinKey" {
                    continue;
                }
                conflict |= attr(&subject.attrs, name)
                    .is_some_and(|present| !scalar_equals(Some(present), value));
                attrs.insert(name.clone(), value.clone());
            }
            if conflict {
                let detail = format!("Evidence for {key} would overwrite a static attribute.");
                found.push(refuse(detail, &subject.location.file));
                continue;
            }
            let mut entity = (*subject).clone();
            entity.attrs = Some(Value::Object(attrs));
            joined.push(Cow::Owned(entity));
        }
        Ok(Outcome::measured(joined, found, Vec::new()))
    }

    fn diagnose(&self, _check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError> {
        Ok(())
    }
}

fn candidates<'a>(store: &Store<'a>, kind: &str) -> Vec<&'a EngineEntity> {
    if kind == "declaration" {
        let decls = store.of_kind("declaration").iter().filter(|e| {
            e.provider == "typescript"
                && e.subkind.as_deref() == Some("function")
                && e.location.end_line.is_some()
                && e.location.end_column.is_some()
        });
        let members = store.of_kind("member").iter().filter(|e| {
            e.provider == "typescript"
                && matches!(
                    e.subkind.as_deref(),
                    Some("constructor" | "method" | "getter" | "setter")
                )
                && e.location.end_line.is_some()
                && e.location.end_column.is_some()
        });
        return decls.chain(members).copied().collect();
    }
    store
        .of_kind("module")
        .iter()
        .copied()
        .chain(store.engine().repository_files().unwrap_or_default())
        .collect()
}
