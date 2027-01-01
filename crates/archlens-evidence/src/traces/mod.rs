//! Trace observations and unambiguous function summaries from the captured head.

mod checks;
mod spans;

use std::collections::{HashMap, HashSet};

use archlens_core::connectors::model::{ConnectorResult, TraceSpansFacts};
use archlens_core::model::as_measured_list;
use archlens_engine::graph::limits::listed_files;
use archlens_types::EngineEntity;
use archlens_types::graph::ProviderOutput;
use archlens_types::graph::attach::{Family, JoinKey};

use super::{Capture, Source, function_entity, gap};

const SPAN: Family = Family {
    provider: "trace-spans",
    kind: "trace-span",
    key: JoinKey::File,
    link_roles: &[],
};

const INSTANT: Family = Family {
    provider: "trace-spans",
    kind: "trace-instant",
    key: JoinKey::File,
    link_roles: &[],
};

const BY_FUNCTION: Family = Family {
    provider: "trace-spans",
    kind: "trace-by-function",
    key: JoinKey::EntityId,
    link_roles: &[],
};

pub(super) const SOURCE: Source = Source {
    families: &[SPAN, INSTANT, BY_FUNCTION],
    collect,
};

pub(super) const NEEDS: super::Needs = super::Needs {
    history: false,
    changes: false,
    measurements: true,
    code: true,
    on_request: true,
};

fn trace_label(input: &ConnectorResult<TraceSpansFacts>, index: usize) -> String {
    input
        .facts
        .as_ref()
        .and_then(|facts| facts.source_path.clone())
        .or_else(|| {
            input
                .checks
                .inputs
                .iter()
                .find_map(|entry| entry.path.clone())
        })
        .unwrap_or_else(|| format!("trace input {index}"))
}

fn collect(capture: &Capture<'_>) -> Result<Option<ProviderOutput>, String> {
    let inputs = as_measured_list(
        capture
            .inputs
            .measured
            .and_then(|measured| measured.spans.as_ref())
            .and_then(|sides| sides.head.as_ref()),
    );
    if inputs.is_empty() {
        return Ok(None);
    }

    let files: HashSet<String> = listed_files(capture.head)
        .into_iter()
        .map(str::to_owned)
        .collect();
    let mut functions = HashMap::<String, Vec<&EngineEntity>>::new();
    for entity in capture.code.iter().flat_map(|provider| &provider.entities) {
        if function_entity(entity)
            && let Some(file) = checks::path(&entity.location.file)
        {
            functions.entry(file).or_default().push(entity);
        }
    }

    let mut output = ProviderOutput {
        provider: SPAN.provider.into(),
        ..ProviderOutput::default()
    };
    let mut rows = spans::Rows::new(files, functions);

    for (input_index, input) in inputs.into_iter().enumerate() {
        let label = trace_label(input, input_index);
        if !capture.matches_revision(input) {
            gap(
                &mut output,
                SOURCE.families,
                None,
                None,
                format!(
                    "Trace input {label} was rejected because its revision is not verified for the captured head. {}",
                    input.status_lines.join(" ")
                ),
            );
            continue;
        }
        let Some(facts) = input.facts.as_ref() else {
            gap(
                &mut output,
                SOURCE.families,
                None,
                None,
                format!(
                    "Trace input {label} has no validated facts. {}",
                    input.status_lines.join(" ")
                ),
            );
            continue;
        };

        rows.add_input(&mut output, input, input_index, &label, facts);
    }

    rows.finish(&mut output);
    Ok(Some(output))
}

#[cfg(test)]
mod tests {
    use archlens_core::connectors::checks::CaptureContext;
    use archlens_core::connectors::model::TraceSpansFacts;
    use archlens_core::model::{MeasuredSideResult, Sides};
    use archlens_core::review_bundle::MeasuredInputs;
    use archlens_engine::to_engine_snapshot;
    use archlens_inputs::trace_spans::{TraceSpansRawInput, parse_trace_spans};
    use archlens_query::EngineQuery;
    use archlens_types::EngineEntity;
    use archlens_types::EngineLocation;
    use archlens_types::graph::ProviderOutput;
    use indexmap::IndexMap;
    use serde_json::{Value, json};

    use super::super::{Capture, Inputs};
    use super::{BY_FUNCTION, SOURCE};

    fn trace_input(
        path: &str,
        revision: &str,
        events: Value,
    ) -> archlens_core::connectors::model::ConnectorResult<TraceSpansFacts> {
        let context = CaptureContext {
            head_revision: Some("head".into()),
            captured_files: Some(IndexMap::from([(
                "src/lib.rs".into(),
                "one\ntwo\nthree\nfour\nfive\nsix\n".into(),
            )])),
            ..CaptureContext::default()
        };
        parse_trace_spans(
            TraceSpansRawInput {
                raw: json!({ "traceEvents": events }).to_string().into_bytes(),
                source_path: Some(path.into()),
                revision: Some(revision.into()),
            },
            Some(&context),
        )
    }

    fn function(id: &str, name: &str, first: u32, end: u32, end_column: u32) -> EngineEntity {
        EngineEntity {
            id: id.into(),
            kind: "declaration".into(),
            subkind: Some("function".into()),
            provider: "typescript".into(),
            name: Some(name.into()),
            qualified_name: Some(name.into()),
            exported: Some(false),
            location: EngineLocation {
                file: "src/lib.rs".into(),
                line: first,
                column: 1,
                end_line: Some(end),
                end_column: Some(end_column),
            },
            certainty: "syntax".into(),
            text: None,
            attrs: None,
        }
    }

    fn fixture() -> (
        archlens_types::EngineSnapshot,
        ProviderOutput,
        MeasuredInputs,
    ) {
        let mut head = to_engine_snapshot(&Default::default(), &Default::default());
        head.revision = Some("head".into());
        head.inventory.push("src/lib.rs".into());
        head.files.insert(
            "src/lib.rs".into(),
            "one\ntwo\nthree\nfour\nfive\nsix\n".into(),
        );
        let functions = vec![
            function("typescript:mapped", "mapped", 1, 2, 1),
            function("typescript:unknown", "unknown", 4, 4, 10),
            function("typescript:left", "left", 6, 6, 10),
            function("typescript:right", "right", 6, 6, 12),
        ];
        let code = ProviderOutput {
            provider: "typescript".into(),
            entities: functions,
            collected: ["declaration".into()].into(),
            ..ProviderOutput::default()
        };
        let valid = trace_input(
            "trace.json",
            "head",
            json!([
                {"ph":"X", "name":"first", "pid":7, "tid":"main", "ts":10, "dur":3, "args":{"file":"src/lib.rs", "line":1}},
                {"ph":"X", "name":"repeat", "pid":7, "tid":"main", "ts":14, "dur":9, "args":{"file":"src/lib.rs", "line":1, "unmeasured":true}},
                {"ph":"X", "name":"file-only", "pid":7, "tid":"main", "ts":25, "dur":1, "args":{"file":"src/lib.rs"}},
                {"ph":"X", "name":"unknown-time", "pid":7, "tid":"main", "ts":30, "dur":100, "args":{"file":"src/lib.rs", "line":4, "unmeasured":true}},
                {"ph":"X", "name":"ambiguous", "pid":7, "tid":"main", "ts":35, "dur":2, "args":{"file":"src/lib.rs", "line":6}},
                {"ph":"i", "name":"mark", "pid":7, "tid":"main", "ts":40, "s":"g"}
            ]),
        );
        let stale = trace_input(
            "stale.json",
            "old",
            json!([
                {"ph":"X", "name":"stale-row", "pid":7, "tid":"main", "ts":1, "dur":1, "args":{"file":"src/lib.rs", "line":1}}
            ]),
        );
        let measured = MeasuredInputs {
            spans: Some(Sides {
                base: None,
                head: Some(MeasuredSideResult::Many(vec![valid, stale])),
            }),
            ..MeasuredInputs::default()
        };
        (head, code, measured)
    }

    #[test]
    fn query_keeps_repeats_units_and_gaps_without_attributing_ambiguous_or_stale_rows() {
        let (head, code, measured) = fixture();

        let output = (SOURCE.collect)(&Capture {
            head: &head,
            code: std::slice::from_ref(&code),
            inputs: Inputs {
                history: None,
                measured: Some(&measured),
                runtime: None,
                changed: None,
                extra: None,
            },
        })
        .unwrap()
        .unwrap();
        let engine = super::super::engine(&head, vec![code, output]);
        let result = engine.query_all(&json!([["extensions"]])).unwrap();

        let row = |name: &str| {
            result
                .items
                .iter()
                .find(|item| {
                    item.attrs
                        .as_ref()
                        .and_then(|attrs| attrs["eventName"].as_str())
                        == Some(name)
                })
                .unwrap_or_else(|| panic!("missing trace row {name}"))
        };
        let repeated = [row("first"), row("repeat")];
        assert_ne!(repeated[0].id, repeated[1].id);
        let attrs = repeated[0].attrs.as_ref().unwrap();
        assert_eq!(attrs["pid"], 7);
        assert_eq!(attrs["tid"], "main");
        assert_eq!(attrs["tsUs"], 10);
        assert_eq!(attrs["durationUs"], 3);
        assert!(
            row("repeat")
                .attrs
                .as_ref()
                .unwrap()
                .get("durationUs")
                .is_none()
        );

        let mapped = result
            .items
            .iter()
            .find(|item| {
                item.attrs
                    .as_ref()
                    .is_some_and(|attrs| attrs["joinKey"] == "typescript:mapped")
            })
            .expect("mapped function summary");
        let attrs = mapped.attrs.as_ref().unwrap();
        assert_eq!(attrs["durationUs"], 3);
        assert_eq!(attrs["spanCount"], 2);
        let unknown = result
            .items
            .iter()
            .find(|item| {
                item.attrs
                    .as_ref()
                    .is_some_and(|attrs| attrs["joinKey"] == "typescript:unknown")
            })
            .expect("unmeasured function summary");
        assert_eq!(unknown.attrs.as_ref().unwrap()["spanCount"], 1);
        assert!(unknown.attrs.as_ref().unwrap().get("durationUs").is_none());
        assert_eq!(row("mark").attrs.as_ref().unwrap()["scope"], "g");
        assert!(result.items.iter().all(|item| {
            item.attrs
                .as_ref()
                .and_then(|attrs| attrs["eventName"].as_str())
                != Some("stale-row")
        }));
        for name in [
            "file-only",
            "ambiguous",
            "unknown-time",
            "mark",
            "stale.json",
        ] {
            assert!(
                result
                    .limits
                    .iter()
                    .any(|limit| limit.detail.contains(name)),
                "missing named trace gap {name}: {:?}",
                result.limits
            );
        }
        assert!(!result.items.iter().any(|item| {
            item.attrs.as_ref().is_some_and(|attrs| {
                attrs["joinKey"] == "typescript:left" || attrs["joinKey"] == "typescript:right"
            })
        }));
        assert_eq!(BY_FUNCTION.kind, "trace-by-function");
    }
}
