use super::side::SIDES;
use archlens_core::connectors::model::{ConnectorResult, TraceTrackId};
use archlens_core::js::number_to_string;
use archlens_core::{ReviewViewsData, Sides, as_measured_list};
use archlens_report_model::records::FlowSide;

fn push_side_results<T>(
    out: &mut Vec<String>,
    kind: &str,
    sides: Option<&Sides<T>>,
    results: impl Fn(&T) -> Vec<String>,
) {
    let Some(sides) = sides.filter(|s| s.base.is_some() || s.head.is_some()) else {
        return;
    };
    for side in SIDES {
        let value = match side {
            FlowSide::Base => &sides.base,
            FlowSide::Head => &sides.head,
        };
        let lines = value.as_ref().map(&results).unwrap_or_default();
        let name = side.as_str();
        if lines.is_empty() {
            out.push(format!("{kind} at {name}: none"));
        }
        out.extend(
            lines
                .into_iter()
                .map(|line| format!("{kind} at {name}: {line}")),
        );
    }
}

/// The input's manifest path, else what the facts name as their source, else `unknown`.
fn source_of<'a, F>(result: &'a ConnectorResult<F>, fallback: Option<&'a str>) -> &'a str {
    result
        .checks
        .inputs
        .first()
        .and_then(|i| i.path.as_deref())
        .or(fallback)
        .unwrap_or("unknown")
}

pub(super) fn comma_or_none(items: impl Iterator<Item = String>) -> String {
    let joined = items.collect::<Vec<_>>().join(", ");
    if joined.is_empty() {
        "none".to_owned()
    } else {
        joined
    }
}

/// One line per result of a measured input, when either side has one.
pub(super) fn push_measured(out: &mut Vec<String>, data: &ReviewViewsData) {
    let track = |id: &TraceTrackId| match id {
        TraceTrackId::Number(n) => number_to_string(*n),
        TraceTrackId::Name(name) => name.clone(),
    };
    push_side_results(out, "spans", data.spans.as_ref(), |result| {
        let status = &result.checks.revision.status;
        let facts = result.facts.as_ref();
        let src = source_of(result, facts.and_then(|f| f.source_path.as_deref()));
        let Some(facts) = facts else {
            return vec![format!("unavailable ({src}; {status})")];
        };
        let threads = comma_or_none(facts.threads.iter().map(|t| {
            let name = t
                .name
                .as_ref()
                .filter(|n| !n.is_empty())
                .map_or_else(String::new, |n| format!(" \"{n}\""));
            format!("{}:{}{name}", track(&t.pid), track(&t.tid))
        }));
        let command = facts
            .command
            .as_ref()
            .filter(|c| !c.is_empty())
            .map_or_else(String::new, |c| format!(", command {c}"));
        vec![format!(
            "{} spans, {} instants from {src} ({status}{command}); threads: {threads}",
            facts.spans.len(),
            facts.instants.len()
        )]
    });
    push_side_results(out, "testResults", data.test_results.as_ref(), |value| {
        as_measured_list(Some(value))
            .into_iter()
            .map(|result| {
                let status = &result.checks.revision.status;
                let src = source_of(result, None);
                let Some(facts) = &result.facts else {
                    return format!("unavailable ({src}; {status})");
                };
                let suites = comma_or_none(facts.suites.iter().map(|s| s.file.clone()));
                format!(
                    "{}/{} passed ({} failed, {} skipped) across {} suites from {src} ({status}); suites: {suites}",
                    facts.passed_tests,
                    facts.total_tests,
                    facts.failed_tests,
                    facts.skipped_tests,
                    facts.suites.len()
                )
            })
            .collect()
    });
    push_side_results(out, "gates", data.gates.as_ref(), |value| {
        as_measured_list(Some(value))
            .into_iter()
            .map(|result| {
                let status = &result.checks.revision.status;
                let facts = result.facts.as_ref();
                let src = source_of(result, facts.and_then(|f| f.source_path.as_deref()));
                let Some(facts) = facts else {
                    return format!("unavailable ({src}; {status})");
                };
                let ids = comma_or_none(facts.gates.iter().map(|g| g.id.clone()));
                format!(
                    "{}/{} passed ({} failed) from {src} ({status}); gates: {ids}",
                    facts.passed_gates, facts.total_gates, facts.failed_gates
                )
            })
            .collect()
    });
    push_side_results(out, "gpuFrame", data.gpu_frame.as_ref(), |value| {
        as_measured_list(Some(value))
            .into_iter()
            .map(|result| {
                let status = &result.checks.revision.status;
                let facts = result.facts.as_ref();
                let src = source_of(result, facts.and_then(|f| f.source_path.as_deref()));
                let Some(facts) = facts else {
                    return format!("unavailable ({src}; {status})");
                };
                let count =
                    |n: Option<u64>| n.map_or_else(|| "unmeasured".to_owned(), |n| n.to_string());
                let passes = comma_or_none(facts.passes.iter().map(|p| {
                    format!(
                        "{} ({}->{})",
                        p.id,
                        count(p.recorded_ops),
                        count(p.encoded_passes)
                    )
                }));
                format!(
                    "{} passes [{}, scope={}] from {src} ({status}); passes: {passes}",
                    facts.passes.len(),
                    facts.backend,
                    facts.scope
                )
            })
            .collect()
    });
}
