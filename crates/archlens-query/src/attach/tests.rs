use serde_json::{Value, json};

use crate::{EngineQuery, QueryResult};
use archlens_engine::graph::Engine;
use archlens_types::graph::{ProviderOutput, SnapshotFacts};
use archlens_types::ts_types::EngineEntity;

fn entity(id: &str, kind: &str, subkind: &str, provider: &str, attrs: Value) -> EngineEntity {
    serde_json::from_value(json!({
        "id": id, "kind": kind, "subkind": subkind, "provider": provider, "name": id,
        "location": {"file": "a.ts", "line": 1, "column": 1, "endLine": 2, "endColumn": 1},
        "certainty": "syntax", "attrs": attrs,
    }))
    .expect("entity")
}

fn source(provider: &str, kind: &str, rows: &[(&str, Value)]) -> ProviderOutput {
    let entities = rows
        .iter()
        .enumerate()
        .map(|(index, (key, values))| {
            let mut attrs = values.clone();
            attrs["joinKey"] = json!(key);
            let id = format!("{provider}:{index}");
            entity(&id, "extension", kind, provider, attrs)
        })
        .collect();
    ProviderOutput {
        provider: provider.into(),
        entities,
        collected: [kind.to_string()].into(),
        ..ProviderOutput::default()
    }
}

/// Changed functions, their CPU time and their test hits.
fn outputs() -> Vec<ProviderOutput> {
    let names = [
        "cold", "covered", "double", "hot", "hotter", "untimed", "unknown",
    ];
    let code = ProviderOutput {
        provider: "typescript".into(),
        entities: names
            .iter()
            .map(|name| entity(name, "declaration", "function", "typescript", json!({})))
            .collect(),
        collected: ["declaration".to_string()].into(),
        ..ProviderOutput::default()
    };
    let changed: Vec<_> = names.iter().map(|name| (*name, json!({}))).collect();
    let time = |us: u32| json!({"selfUs": us});
    let hits = |count: u32| json!({"hits": count});
    vec![
        code,
        source("changed-functions", "changed-function", &changed),
        source(
            "cpu-profile",
            "cpu-profile-by-function",
            &[
                ("cold", time(0)),
                ("covered", time(90)),
                ("double", time(70)),
                ("double", time(1)),
                ("hot", time(10)),
                ("hotter", time(50)),
                ("unknown", time(80)),
            ],
        ),
        source(
            "istanbul-coverage",
            "istanbul-by-function",
            &[
                ("cold", hits(0)),
                ("covered", hits(9)),
                ("double", hits(0)),
                ("hot", hits(0)),
                ("hotter", hits(1)),
                ("untimed", hits(0)),
            ],
        ),
    ]
}

fn query() -> Value {
    json!({"v": 1, "steps": [
        ["extensions", {"kind": "changed-function"}], ["join", "declaration"],
        ["attach", {"kind": "cpu-profile-by-function", "as": "cpu"}],
        ["attach", {"kind": "istanbul-by-function", "as": "test"}],
        ["where", {"gt": {"cpu.selfUs": 0}, "lte": {"test.hits": 1}}],
        ["orderBy", {"attr": "cpu.selfUs", "direction": "desc"}], ["limit", 10]
    ]})
}

fn answer(outputs: Vec<ProviderOutput>, query: &Value) -> QueryResult {
    let engine = Engine::new(outputs, SnapshotFacts::default()).with_families(super::TEST_FAMILIES);
    engine.query_all(query).expect("query")
}

fn ids(result: &QueryResult) -> Vec<&str> {
    result.items.iter().map(|item| item.id.as_str()).collect()
}

/// `(step, name, ids)` of each gap.
fn gaps(result: &QueryResult) -> Vec<(usize, &str, Vec<&str>)> {
    result
        .unmeasured
        .iter()
        .map(|gap| {
            let ids = gap.ids.iter().map(String::as_str).collect();
            (gap.step, gap.name.as_str(), ids)
        })
        .collect()
}

/// `unknown` is the hottest survivor if a missing hit count passes `lte` as zero.
#[test]
fn two_measurements_filter_and_rank_one_function_and_missing_ones_stay_unknown() {
    let result = answer(outputs(), &query());
    assert_eq!(ids(&result), ["hotter", "hot"]);
    // Once each, at the attach: not again at `where` or `orderBy`.
    assert_eq!(
        gaps(&result),
        [
            (3, "cpu", vec!["double", "untimed"]),
            (4, "test", vec!["unknown"]),
        ]
    );
    let details: Vec<&str> = result.limits.iter().map(|l| l.detail.as_str()).collect();
    assert_eq!(
        details,
        [
            "cpu (cpu-profile-by-function) is unknown for 2 of 7 items at step 3: \
                 1 without a row, 1 with several rows.",
            "test (istanbul-by-function) is unknown for 1 of 7 items at step 4: \
                 1 without a row.",
        ]
    );
}

#[test]
fn an_absent_source_is_named_and_nothing_passes_its_filter() {
    let mut outputs = outputs();
    outputs.pop();
    let result = answer(outputs, &query());
    assert!(result.items.is_empty(), "{:?}", ids(&result));
    let details: Vec<&str> = result.limits.iter().map(|l| l.detail.as_str()).collect();
    assert_eq!(details.len(), 2, "{details:#?}");
    assert_eq!(
        details[1],
        "istanbul-coverage collects no istanbul-by-function facts, \
             so test is unknown for 7 of 7 items at step 4."
    );
    assert_eq!(gaps(&result)[1].2.len(), 7);
}

/// Ranking meets the missing values itself here, and the bounds sit on measured values.
#[test]
fn ranking_leaves_out_an_unmeasured_item_and_keeps_a_measured_zero() {
    let ranked = |bounds: Option<Value>| {
        let mut steps = vec![
            json!(["extensions", {"kind": "changed-function"}]),
            json!(["join", "declaration"]),
            json!(["attach", {"kind": "cpu-profile-by-function", "as": "cpu"}]),
        ];
        if let Some(bounds) = bounds {
            steps.push(json!(["where", bounds]));
        }
        steps.push(json!(["orderBy", {"attr": "cpu.selfUs", "direction": "desc"}]));
        answer(outputs(), &Value::Array(steps))
    };
    let all = ranked(None);
    assert_eq!(ids(&all), ["covered", "unknown", "hotter", "hot", "cold"]);
    assert_eq!(gaps(&all), [(3, "cpu", vec!["double", "untimed"])]);
    assert_eq!(all.limits.len(), 1, "{:#?}", all.limits);
    let bounded = ranked(Some(
        json!({"gte": {"cpu.selfUs": 10}, "lt": {"cpu.selfUs": 80}}),
    ));
    assert_eq!(ids(&bounded), ["hotter", "hot"]);
}

/// Each provider's missing values are its own, so narrowing to one keeps only its gap.
#[test]
fn a_gap_belongs_to_the_provider_that_lacks_the_value() {
    let code = |provider: &str, id: &str| ProviderOutput {
        provider: provider.into(),
        entities: vec![entity(id, "declaration", "function", provider, json!({}))],
        collected: ["declaration".to_string()].into(),
        ..ProviderOutput::default()
    };
    let asked = |last: &[Value]| {
        let mut steps = vec![
            json!(["declarations"]),
            json!(["where", {"gt": {"size": 0}}]),
        ];
        steps.extend_from_slice(last);
        let outputs = vec![code("rust", "rust:fn"), code("typescript", "ts:fn")];
        answer(outputs, &Value::Array(steps))
    };
    let owners = |result: &QueryResult| -> Vec<String> {
        result
            .unmeasured
            .iter()
            .map(|g| g.provider.clone())
            .collect()
    };
    assert_eq!(owners(&asked(&[])), ["rust", "typescript"]);
    let narrowed = asked(&[json!(["provider", "typescript"])]);
    assert_eq!(owners(&narrowed), ["typescript"]);
    assert!(
        narrowed.limits.iter().all(|l| l.provider == "typescript"),
        "{:#?}",
        narrowed.limits
    );
}

/// A Rust function and a TypeScript method are keyed by their own ids, history by their file.
#[test]
fn any_function_takes_a_measurement_by_id_and_history_by_its_file() {
    let code = |provider: &str, id: &str, kind: &str, subkind: &str| ProviderOutput {
        provider: provider.into(),
        entities: vec![entity(id, kind, subkind, provider, json!({}))],
        collected: [kind.to_string()].into(),
        ..ProviderOutput::default()
    };
    let outputs = || {
        vec![
            code("rust", "rust:fn", "declaration", "function"),
            code("typescript", "ts:method", "member", "method"),
            source(
                "cpu-profile",
                "cpu-profile-by-function",
                &[
                    ("rust:fn", json!({"selfUs": 2})),
                    ("ts:method", json!({"selfUs": 3})),
                ],
            ),
            source(
                "git-history",
                "git-history-by-file",
                &[("a.ts", json!({"churn": 4}))],
            ),
        ]
    };
    for (select, id, self_us) in [("declarations", "rust:fn", 2), ("members", "ts:method", 3)] {
        let query = json!([
            [select],
            ["attach", {"kind": "cpu-profile-by-function", "as": "cpu"}],
            ["attach", {"kind": "git-history-by-file", "as": "history"}],
        ]);
        let result = answer(outputs(), &query);
        assert_eq!(ids(&result), [id]);
        let attrs = result.items[0].attrs.as_ref().expect("attrs");
        assert_eq!(attrs, &json!({"cpu.selfUs": self_us, "history.churn": 4}));
        assert!(gaps(&result).is_empty(), "{:?}", result.unmeasured);
    }
}

#[test]
fn provider_typescript_keeps_prior_evidence_limits_and_drops_other_provider_limits() {
    let mut ts_fn = entity("ts:fn", "declaration", "function", "typescript", json!({}));
    ts_fn.location.file = "a.ts".into();
    let mut rs_fn = entity("rs:fn", "declaration", "function", "rust", json!({}));
    rs_fn.location.file = "b.rs".into();
    let parse_limit = |file: &str| {
        serde_json::from_value(json!({
            "provider": "rust",
            "kind": "parse-error",
            "detail": format!("parse error in {file}"),
            "location": {"file": file, "line": 1, "column": 1},
        }))
        .expect("limit")
    };
    let outputs = vec![
        ProviderOutput {
            provider: "typescript".into(),
            universe: vec!["a.ts".into(), "shared.txt".into()],
            entities: vec![ts_fn],
            collected: ["declaration".to_string()].into(),
            ..ProviderOutput::default()
        },
        ProviderOutput {
            provider: "rust".into(),
            universe: vec!["b.rs".into(), "shared.txt".into()],
            entities: vec![rs_fn],
            collected: ["declaration".to_string()].into(),
            limits: vec![parse_limit("b.rs"), parse_limit("shared.txt")],
            ..ProviderOutput::default()
        },
        source("cpu-profile", "cpu-profile-by-function", &[]),
    ];
    let query = json!([
        ["declarations"],
        ["attach", {"kind": "cpu-profile-by-function", "as": "cpu"}],
        ["provider", "typescript"],
    ]);
    let result = answer(outputs, &query);
    assert_eq!(ids(&result), ["ts:fn"]);
    assert_eq!(gaps(&result), [(2, "cpu", vec!["ts:fn", "rs:fn"])]);
    assert_eq!(result.limits.len(), 1, "{:?}", result.limits);
    assert_eq!(result.limits[0].provider, "cpu-profile");
    assert_eq!(result.limits[0].kind, "not-collected");
}

#[test]
fn relaxed_trace_shows_elsewhere_match_and_first_attach_owns_compared_gap() {
    let at_file = |id: &str, kind: &str, subkind: Option<&str>, file: &str, attrs: Value| {
        let mut found = entity(id, kind, subkind.unwrap_or(""), "typescript", attrs);
        if subkind.is_none() {
            found.subkind = None;
        }
        found.location.file = file.into();
        found
    };
    let contains = |from: &str, to: &str, file: &str| {
        serde_json::from_value(json!({
            "kind": "contains",
            "from": from,
            "to": to,
            "provider": "typescript",
            "location": {"file": file, "line": 1, "column": 1},
            "certainty": "syntax",
            "resolved": true,
        }))
        .expect("relation")
    };
    let ts = ProviderOutput {
        provider: "typescript".into(),
        entities: vec![
            at_file("m:a", "module", None, "a.ts", json!({})),
            at_file("m:b", "module", None, "b.ts", json!({})),
            at_file(
                "ts:1",
                "declaration",
                Some("function"),
                "a.ts",
                json!({"score": 5}),
            ),
            at_file("ts:2", "declaration", Some("function"), "b.ts", json!({})),
        ],
        relations: vec![
            contains("m:a", "ts:1", "a.ts"),
            contains("m:b", "ts:2", "b.ts"),
        ],
        collected: ["module", "declaration"]
            .into_iter()
            .map(str::to_string)
            .collect(),
        ..ProviderOutput::default()
    };
    let engine =
        Engine::new(vec![ts], SnapshotFacts::default()).with_families(super::TEST_FAMILIES);
    let error = engine
        .query_one(&json!([
            ["files", "b.ts"],
            ["declarations"],
            ["where", {"gt": {"score": 0}}],
        ]))
        .expect_err("not-collected");
    assert_eq!(error.code, "not-collected");
    assert!(
        error
            .message
            .contains("score is unknown for 1 items at step 3, so they are left out."),
        "{}",
        error.message
    );
    assert!(
            error.message.contains(
                "    where({\"gt\":{\"score\":0}}): 0 in the 1 declaration selected; 1 found elsewhere: a.ts:1"
            ),
            "{}",
            error.message
        );

    let shared_alias = vec![
        ProviderOutput {
            provider: "typescript".into(),
            entities: vec![entity(
                "ts:1",
                "declaration",
                "function",
                "typescript",
                json!({}),
            )],
            collected: ["declaration".to_string()].into(),
            ..ProviderOutput::default()
        },
        source(
            "cpu-profile",
            "cpu-profile-by-function",
            &[("ts:1", json!({"other": 1}))],
        ),
        source(
            "istanbul-coverage",
            "istanbul-by-function",
            &[("ts:1", json!({"hits": 1}))],
        ),
    ];
    let result = answer(
        shared_alias,
        &json!([
            ["declarations"],
            ["attach", {"kind": "cpu-profile-by-function", "as": "m"}],
            ["attach", {"kind": "istanbul-by-function", "as": "m"}],
            ["where", {"gt": {"m.selfUs": 0}}],
        ]),
    );
    assert_eq!(gaps(&result), [(4, "m.selfUs", vec!["ts:1"])]);
    assert_eq!(result.unmeasured[0].provider, "cpu-profile");
}
