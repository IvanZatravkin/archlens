use super::*;

pub(super) const SPEC: Spec = Spec {
    first: First::Never,
    required: true,
    evidence: Evidence::None,
};

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq)]
pub struct Args {
    terms: Vec<String>,
}

pub(super) fn parse(arg: Argument<'_>) -> Result<Args, QueryError> {
    arg.check(|value| {
        value.as_array().is_some_and(|items| {
            !items.is_empty()
                && items
                    .iter()
                    .all(|item| item.as_str().is_some_and(|term| !is_blank(term)))
        })
    })?;
    let terms = arg
        .required()
        .as_array()
        .expect("terms")
        .iter()
        .map(|item| item.as_str().expect("term").to_lowercase())
        .collect();
    Ok(Args { terms })
}

fn match_tier(entity: &EngineEntity, terms: &[String]) -> Option<u8> {
    if let Some(name) = entity.name.as_deref().map(str::to_lowercase) {
        if terms.contains(&name) {
            return Some(0);
        }
        if terms.iter().any(|term| name.contains(term.as_str())) {
            return Some(1);
        }
    }
    if attr(&entity.attrs, "signature")
        .and_then(Value::as_str)
        .map(str::to_lowercase)
        .is_some_and(|sig| terms.iter().any(|term| sig.contains(term.as_str())))
    {
        return Some(2);
    }
    if attr(&entity.attrs, "doc")
        .and_then(Value::as_str)
        .map(str::to_lowercase)
        .is_some_and(|doc| terms.iter().any(|term| doc.contains(term.as_str())))
    {
        return Some(3);
    }
    None
}

fn using_files(entity: &EngineEntity) -> Option<f64> {
    attr(&entity.attrs, "usingFiles").and_then(Value::as_f64)
}

fn cmp_using_files(a: Option<f64>, b: Option<f64>) -> Ordering {
    match (a, b) {
        (Some(x), Some(y)) => y.partial_cmp(&x).unwrap_or(Ordering::Equal),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => Ordering::Equal,
    }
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
        _cx: &Context<'_, 'a>,
        input: Option<&[Item<'a>]>,
    ) -> Result<Outcome<'a>, QueryError> {
        let mut matches: Vec<(u8, Option<f64>, Item<'a>)> = input
            .unwrap_or_default()
            .iter()
            .filter_map(|item| {
                let tier = match_tier(item, &self.terms)?;
                Some((tier, using_files(item), item.clone()))
            })
            .collect();
        matches.sort_by(|(tier_a, usage_a, a), (tier_b, usage_b, b)| {
            tier_a
                .cmp(tier_b)
                .then_with(|| cmp_using_files(*usage_a, *usage_b))
                .then_with(|| utf16_cmp(&a.location.file, &b.location.file))
                .then(a.location.line.cmp(&b.location.line))
                .then_with(|| utf16_cmp(&a.id, &b.id))
        });
        let items = matches.into_iter().map(|(_, _, item)| item).collect();
        Ok(Outcome::selection(items, Vec::new()))
    }

    fn diagnose(&self, _check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use archlens_engine::graph::Engine;
    use archlens_types::EngineEntity;
    use archlens_types::graph::attach::{Family, JoinKey};
    use archlens_types::graph::{ProviderOutput, SnapshotFacts};
    use serde_json::{Value, json};

    use crate::query::{evaluate, recipe, store::Store};

    const FAMILIES: [Family; 1] = [Family {
        kind: "export-index",
        provider: "export-discovery",
        key: JoinKey::EntityId,
        link_roles: &[],
    }];

    fn export(id: &str, name: &str, file: &str, line: u32, attrs: Value) -> EngineEntity {
        serde_json::from_value(json!({
            "id": id,
            "kind": "extension",
            "subkind": "export-index",
            "provider": "export-discovery",
            "name": name,
            "location": {"file": file, "line": line, "column": 1},
            "certainty": "syntax",
            "attrs": attrs,
        }))
        .expect("export entity")
    }

    fn engine_with(entities: Vec<EngineEntity>) -> Engine {
        let output = ProviderOutput {
            provider: "export-discovery".into(),
            entities,
            collected: ["export-index".into()].into(),
            ..ProviderOutput::default()
        };
        Engine::new(vec![output], SnapshotFacts::default()).with_families(FAMILIES)
    }

    fn eval(engine: &Engine, query: &Value) -> (Vec<String>, Vec<usize>, usize, usize) {
        let steps = recipe::parse_query(engine.families(), query).expect("valid query");
        let store = Store::new(engine);
        let result = evaluate::evaluate(&store, &steps).expect("evaluate");
        let ids = result.items.iter().map(|item| item.id.clone()).collect();
        (
            ids,
            result.counts(),
            result.limits.len(),
            result.unmeasured.len(),
        )
    }

    #[test]
    fn matches_literally_ranks_tiers_usage_and_location_and_preserves_counts_before_limit() {
        let engine = engine_with(vec![
            export(
                "d:doc-hi",
                "other",
                "a.ts",
                1,
                json!({"doc": "compute rate", "usingFiles": 99}),
            ),
            export(
                "d:sig-hi",
                "helper",
                "a.ts",
                2,
                json!({"signature": "fn(perHour: number)", "usingFiles": 50}),
            ),
            export(
                "d:part-doc",
                "getRate",
                "b.ts",
                1,
                json!({"doc": "perhour", "usingFiles": 1}),
            ),
            export(
                "d:part-hi",
                "rateLimit",
                "a.ts",
                1,
                json!({"usingFiles": 4}),
            ),
            export("d:exact-unk", "PERHOUR", "z.ts", 1, json!({})),
            export("d:exact-zero", "Rate", "y.ts", 1, json!({"usingFiles": 0})),
            export("d:exact-hi", "rate", "x.ts", 1, json!({"usingFiles": 2})),
            export("d:tie-b", "rateFn", "a.ts", 5, json!({"usingFiles": 1})),
            export("d:tie-a", "rateFn", "a.ts", 5, json!({"usingFiles": 1})),
            export("d:tie-line", "rateFn", "a.ts", 2, json!({"usingFiles": 1})),
            export(
                "d:non-str",
                "miss",
                "a.ts",
                1,
                json!({"signature": 123, "doc": ["rate"]}),
            ),
            export(
                "d:literal",
                "lit",
                "a.ts",
                1,
                json!({"signature": "x a.b+ y"}),
            ),
            export("d:regex", "reg", "a.ts", 1, json!({"signature": "x aXb y"})),
        ]);

        let ranked = json!([
            ["extensions", {"kind": "export-index"}],
            ["text", ["Rate", "perHour"]]
        ]);
        let (ids, counts, limits, unmeasured) = eval(&engine, &ranked);
        assert_eq!(
            ids,
            vec![
                "d:exact-hi",
                "d:exact-zero",
                "d:exact-unk",
                "d:part-hi",
                "d:tie-line",
                "d:tie-a",
                "d:tie-b",
                "d:part-doc",
                "d:sig-hi",
                "d:doc-hi",
            ]
        );
        assert_eq!(counts, vec![13, 10]);
        assert_eq!((limits, unmeasured), (0, 0));

        let limited = json!([
            ["extensions", {"kind": "export-index"}],
            ["text", ["Rate", "perHour"]],
            ["limit", 4]
        ]);
        let (top, limited_counts, _, _) = eval(&engine, &limited);
        assert_eq!(
            top,
            vec!["d:exact-hi", "d:exact-zero", "d:exact-unk", "d:part-hi"]
        );
        assert_eq!(limited_counts, vec![13, 10, 4]);

        let literal = json!([
            ["extensions", {"kind": "export-index"}],
            ["text", ["a.b+"]]
        ]);
        assert_eq!(eval(&engine, &literal).0, vec!["d:literal"]);

        let none = json!([
            ["extensions", {"kind": "export-index"}],
            ["text", ["absent"]]
        ]);
        let (empty, none_counts, _, _) = eval(&engine, &none);
        assert!(empty.is_empty());
        assert_eq!(none_counts, vec![13, 0]);
    }

    #[test]
    fn rejects_invalid_text_arguments_and_opening_position() {
        for bad in [
            json!([["extensions", {"kind": "export-index"}], ["text"]]),
            json!([["extensions", {"kind": "export-index"}], ["text", []]]),
            json!([["extensions", {"kind": "export-index"}], ["text", [""]]]),
            json!([["extensions", {"kind": "export-index"}], ["text", ["  \t "]]]),
            json!([["extensions", {"kind": "export-index"}], ["text", ["ok", 1]]]),
            json!([["extensions", {"kind": "export-index"}], ["text", "rate"]]),
            json!([["text", ["rate"]]]),
        ] {
            let err = recipe::parse_query(&FAMILIES, &bad).expect_err(&bad.to_string());
            assert_eq!(err.code, "invalid-step", "{bad}");
        }
    }
}
