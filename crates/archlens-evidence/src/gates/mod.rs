//! Recorded gate outcomes, kept as individual observations across suites.

use std::collections::HashSet;

use archlens_core::connectors::model::{ConnectorResult, GatesFacts};
use archlens_core::model::as_measured_list;
use archlens_engine::graph::limits::listed_files;
use archlens_types::EngineEntity;
use archlens_types::graph::ProviderOutput;
use archlens_types::graph::attach::{Family, JoinKey};
use serde_json::json;

use super::{Capture, Needs, Source, file_location, gap};

const GATES: Family = Family {
    provider: "gates",
    kind: "gate-result",
    key: JoinKey::File,
    link_roles: &[],
};

pub(super) const SOURCE: Source = Source {
    families: &[GATES],
    collect,
};

pub(super) const NEEDS: Needs = Needs {
    history: false,
    changes: false,
    measurements: true,
    code: false,
    on_request: true,
};

fn suite_name(result: &ConnectorResult<GatesFacts>, index: usize) -> String {
    result
        .checks
        .inputs
        .iter()
        .find_map(|input| input.suite.as_deref())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("suite {index}"))
}

fn collect(capture: &Capture<'_>) -> Result<Option<ProviderOutput>, String> {
    let suites = as_measured_list(
        capture
            .inputs
            .measured
            .and_then(|measured| measured.gates.as_ref())
            .and_then(|sides| sides.head.as_ref()),
    );
    if suites.is_empty() {
        return Ok(None);
    }

    let files: HashSet<_> = listed_files(capture.head).into_iter().collect();
    let mut output = ProviderOutput {
        provider: GATES.provider.into(),
        ..ProviderOutput::default()
    };

    for (suite_index, result) in suites.into_iter().enumerate() {
        let suite = suite_name(result, suite_index);
        let Some(facts) = result.facts.as_ref() else {
            gap(
                &mut output,
                SOURCE.families,
                None,
                None,
                format!(
                    "Gate suite {suite} has no validated outcomes. {}",
                    result.status_lines.join(" ")
                ),
            );
            continue;
        };

        if !capture.matches_revision(result) {
            let names = facts
                .gates
                .iter()
                .map(|gate| gate.id.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            let outcomes = if names.is_empty() {
                suite.clone()
            } else {
                names
            };
            gap(
                &mut output,
                SOURCE.families,
                None,
                None,
                format!(
                    "Gate outcomes {outcomes} from {suite} were rejected because the revision does not match this capture. {}",
                    result.status_lines.join(" ")
                ),
            );
            continue;
        }

        output.collected.insert(GATES.kind.into());
        for gate in &facts.gates {
            let source = gate.source.as_deref().filter(|path| !path.is_empty());
            let join_key = source.filter(|path| files.contains(*path));
            if join_key.is_none() {
                let detail = match source {
                    None => format!("Gate {} has no explicit source path.", gate.id),
                    Some(path) => format!(
                        "Gate {} source {path:?} is not a unique verified path in the captured files.",
                        gate.id
                    ),
                };
                gap(&mut output, SOURCE.families, None, None, detail);
            }

            let mut attrs = json!({
                "gateId": &gate.id,
                "passed": gate.passed,
                "gateCount": 1,
                "suite": &suite,
            });
            if let Some(label) = &gate.label {
                attrs["label"] = json!(label);
            }
            if let Some(detail) = &gate.detail {
                attrs["detail"] = json!(detail);
            }
            if let Some(source) = &gate.source {
                attrs["source"] = json!(source);
            }
            if let Some(path) = join_key {
                attrs["joinKey"] = json!(path);
            }

            output.entities.push(EngineEntity {
                id: format!("{}:suite:{suite_index}:{}", GATES.provider, gate.id),
                kind: "extension".into(),
                subkind: Some(GATES.kind.into()),
                provider: GATES.provider.into(),
                name: Some(gate.label.clone().unwrap_or_else(|| gate.id.clone())),
                qualified_name: None,
                exported: None,
                location: file_location(join_key),
                certainty: "measured".into(),
                text: None,
                attrs: Some(attrs),
            });
        }
    }

    Ok(Some(output))
}

#[cfg(test)]
mod tests {
    use archlens_core::connectors::checks::CaptureContext;
    use archlens_core::connectors::model::GatesFacts;
    use archlens_core::model::{MeasuredSideResult, Sides};
    use archlens_core::review_bundle::MeasuredInputs;
    use archlens_engine::to_engine_snapshot;
    use archlens_inputs::gates::{GatesRawInput, parse_gates};
    use archlens_query::EngineQuery;
    use serde_json::json;

    use super::super::{Capture, Inputs};
    use super::{GATES, SOURCE};

    fn gate_result(
        id: &str,
        source: Option<&str>,
        passed: bool,
        revision: &str,
    ) -> archlens_core::connectors::model::ConnectorResult<GatesFacts> {
        let mut gate = json!({
            "id": id,
            "label": format!("Gate {id}"),
            "passed": passed,
            "detail": format!("Observed {id}"),
        });
        if let Some(source) = source {
            gate["source"] = json!(source);
        }
        let input = GatesRawInput {
            raw: json!({
                "schemaVersion": 1,
                "revision": revision,
                "gates": [gate],
            })
            .to_string()
            .into_bytes(),
            source_path: Some(format!("inputs/{id}.json")),
            suite: Some(format!("suite-{id}")),
            revision: Some(revision.into()),
        };
        parse_gates(
            input,
            Some(&CaptureContext {
                head_revision: Some("current".into()),
                ..CaptureContext::default()
            }),
        )
    }

    #[test]
    fn query_keeps_each_verified_outcome_and_names_unlinked_or_stale_gaps() {
        let mut head = to_engine_snapshot(&Default::default(), &Default::default());
        head.revision = Some("current".into());
        head.inventory.push("src/lib.rs".into());
        head.files
            .insert("src/lib.rs".into(), "fn main() {}".into());

        let measured = MeasuredInputs {
            gates: Some(Sides {
                base: None,
                head: Some(MeasuredSideResult::Many(vec![
                    gate_result("linked", Some("src/lib.rs"), true, "current"),
                    gate_result("missing-source", None, false, "current"),
                    gate_result("source-label", Some("ci"), true, "current"),
                    gate_result("stale", Some("src/lib.rs"), true, "old"),
                ])),
            }),
            ..MeasuredInputs::default()
        };
        let output = (SOURCE.collect)(&Capture {
            head: &head,
            code: &[],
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
        let result = super::super::engine(&head, vec![output])
            .query_all(&json!([["extensions", {"kind": GATES.kind}]]))
            .unwrap();

        assert_eq!(result.items.len(), 3);
        let row = |id: &str| {
            result
                .items
                .iter()
                .find(|item| {
                    item.attrs
                        .as_ref()
                        .and_then(|attrs| attrs["gateId"].as_str())
                        == Some(id)
                })
                .unwrap_or_else(|| panic!("missing gate row {id}"))
        };
        let linked = row("linked");
        let attrs = linked.attrs.as_ref().unwrap();
        assert_eq!(attrs["passed"], true);
        assert_eq!(attrs["label"], "Gate linked");
        assert_eq!(attrs["detail"], "Observed linked");
        assert_eq!(attrs["gateCount"], 1);
        assert_eq!(attrs["joinKey"], "src/lib.rs");
        for id in ["missing-source", "source-label"] {
            assert!(row(id).attrs.as_ref().unwrap().get("joinKey").is_none());
        }
        assert!(!result.items.iter().any(|item| {
            item.attrs
                .as_ref()
                .and_then(|attrs| attrs["gateId"].as_str())
                == Some("stale")
        }));
        for id in ["missing-source", "source-label", "stale"] {
            assert!(
                result.limits.iter().any(|limit| limit.detail.contains(id)),
                "missing named gap for {id}: {:?}",
                result.limits
            );
        }

        let absent = (SOURCE.collect)(&Capture {
            head: &head,
            code: &[],
            inputs: Inputs {
                history: None,
                measured: None,
                runtime: None,
                changed: None,
                extra: None,
            },
        })
        .unwrap();
        assert!(absent.is_none(), "Absent gate data must not become zero.");
    }
}
