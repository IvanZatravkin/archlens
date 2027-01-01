use std::borrow::Cow;
use std::collections::HashSet;

use archlens_types::graph::ValueQuery;
use archlens_types::ts_types::{EngineEntity, EngineLimit};
use indexmap::IndexSet;

use crate::attach::Unmeasured;

use super::{
    limits::{self, StepDemand},
    recipe::{Step, checks_resolution},
    schema::{QueryError, Relax},
    store::{Item, Store},
    surface::{Context, Operation, RunState, StepRun},
};

fn place_of(entity: &EngineEntity) -> String {
    format!("{}:{}", entity.location.file, entity.location.line)
}

/// What an empty step finds without the narrowing before it.
struct Relaxed {
    count: usize,
    places: Vec<String>,
    selected: String,
}

fn relaxed<'a>(
    cx: &Context<'_, 'a>,
    operation: &dyn Operation,
    relax: Relax,
    input: &[Item<'a>],
) -> Result<Relaxed, QueryError> {
    let kinds: IndexSet<&str> = input.iter().map(|e| e.kind.as_str()).collect();
    let providers: HashSet<&str> = input.iter().map(|e| e.provider.as_str()).collect();
    let in_scope = |e: &EngineEntity| providers.contains(e.provider.as_str());

    let found = match relax {
        Relax::Nothing => Vec::new(),
        Relax::Anywhere => {
            let mut found = operation.evaluate(cx, None)?.items;
            found.retain(|e| in_scope(e));
            found
        }
        Relax::SameKinds => {
            let all: Vec<Item<'a>> = kinds
                .iter()
                .flat_map(|kind| cx.store.of_kind(kind))
                .filter(|e| in_scope(e))
                .map(|e| Cow::Borrowed(*e))
                .collect();

            operation.evaluate(cx, Some(&all))?.items
        }
    };
    let noun = match kinds.first() {
        Some(kind) if kinds.len() == 1 => {
            format!("{kind}{}", if input.len() == 1 { "" } else { "s" })
        }
        _ => "entities".into(),
    };
    Ok(Relaxed {
        count: found.len(),
        places: found.iter().take(3).map(|e| place_of(e)).collect(),
        selected: format!("{} {noun}", input.len()),
    })
}

struct TraceStep {
    count: usize,
    label: String,
    places: Vec<String>,
    relaxed: Option<Relaxed>,
}

pub(super) struct Evaluation<'a> {
    pub(super) items: Vec<Item<'a>>,
    pub(super) limits: Vec<EngineLimit>,
    pub(super) unmeasured: Vec<Unmeasured>,
    trace: Vec<TraceStep>,
}

impl Evaluation<'_> {
    pub(super) fn counts(&self) -> Vec<usize> {
        self.trace.iter().map(|step| step.count).collect()
    }
}

pub(super) fn evaluate<'a>(
    store: &Store<'a>,
    steps: &[Step],
) -> Result<Evaluation<'a>, QueryError> {
    let mut trace: Vec<TraceStep> = Vec::new();
    let mut state = RunState::new();
    let mut current: Option<Vec<Item<'a>>> = None;
    for (index, step) in steps.iter().enumerate() {
        let input = current.as_deref();
        let policy = step.policy();
        let operation = step.operation();
        let cx = state.context(store, index, step.family);
        let outcome = operation.evaluate(&cx, input)?;

        let families = |input: &[Item<'_>], eligible: &[String]| step.families(input, eligible);
        let demand = StepDemand {
            family: step.family,
            scope: policy.scope,
            families: &families,
        };
        let (eligible, previous_declarations) =
            state.begin_step(store, &demand, &policy, input, &outcome)?;

        let label = step.label();
        state.record_uncollected(
            store,
            &demand,
            index,
            &label,
            &eligible,
            input.unwrap_or_default(),
        );
        operation.diagnose(&mut state.diagnostics(
            store,
            StepRun {
                index,
                family: step.family,
                scope: policy.scope,
                operation,
                label: &label,
                input,
                output: &outcome.items,
                walked: &outcome.walked,
                eligible: &eligible,
                previous_declarations: &previous_declarations,
            },
        ))?;

        let mut limits = outcome.limits;
        if operation.details_import_gaps() && label.starts_with("cycles(") {
            for relation in &outcome.walked {
                let Some(site_id) = relation.site.as_deref() else {
                    continue;
                };
                let Some(site) = store.engine().uncertain_import_site(site_id) else {
                    continue;
                };
                if site.detailed_only
                    && let Some(gap) = limits::detailed_import_limit(relation, site, true)
                {
                    limits.push(gap);
                }
            }
        }
        state.record_outcome(limits, outcome.gaps, &outcome.items);
        let set = input.unwrap_or_default();
        let narrowed = if outcome.items.is_empty()
            && !set.is_empty()
            && trace.iter().all(|step| step.count > 0)
        {
            let cx = state.context(store, index, step.family);
            Some(relaxed(&cx, operation, policy.relax, set)?)
        } else {
            None
        };
        state.record_history(
            step.family,
            policy.scope,
            step.is_evidence(),
            policy.providers.as_deref(),
        );
        trace.push(TraceStep {
            count: outcome.items.len(),
            label,
            places: outcome.items.iter().take(10).map(|e| place_of(e)).collect(),
            relaxed: narrowed,
        });
        current = Some(outcome.items);
    }
    let options = limits::LimitOptions {
        detailed_import_gaps: steps
            .iter()
            .any(|step| step.operation().details_import_gaps()),
        rust_modules_only: matches!(steps, [_, list]
            if list.operation().value_query() == Some(&ValueQuery::RustModules)),
    };
    let (limits, unmeasured) = state.finish(store, options);
    Ok(Evaluation {
        items: current.unwrap_or_default(),
        limits,
        unmeasured,
        trace,
    })
}

/// The message `one()` fails with: the verdict, every step's count, then the limits and a hint.
fn failure_message(
    verdict: String,
    trace: &[TraceStep],
    limits: &[EngineLimit],
    hint: Option<&str>,
) -> String {
    let steps: Vec<String> = trace
        .iter()
        .enumerate()
        .map(|(index, step)| {
            let mut line = format!("  {} {}   {}", index + 1, step.label, step.count);
            if !step.places.is_empty() {
                line = format!("{line}   {}", step.places.join(", "));
            }
            if let Some(relaxed) = &step.relaxed {
                let elsewhere = if relaxed.count == 0 {
                    "none anywhere else either".into()
                } else {
                    format!(
                        "{} found elsewhere: {}",
                        relaxed.count,
                        relaxed.places.join(", ")
                    )
                };
                line = format!(
                    "{line}\n    {}: 0 in the {} selected; {elsewhere}",
                    step.label, relaxed.selected
                );
            }
            line
        })
        .collect();
    let mut message = vec![verdict, steps.join("\n")];
    message.extend(limits.iter().map(|limit| {
        let provider = if limit.provider.is_empty() {
            String::new()
        } else {
            format!(" ({})", limit.provider)
        };
        let at = limit.location.as_ref().map_or_else(String::new, |at| {
            let line = if at.line == 0 {
                String::new()
            } else {
                format!(":{}", at.line)
            };
            format!(" {}{line}", at.file)
        });
        format!("  limit {}{provider}{at}: {}", limit.kind, limit.detail)
    }));
    message.extend(hint.map(str::to_string));
    message.join("\n")
}

pub(super) fn single<'a>(
    evaluation: Evaluation<'a>,
    steps: &[Step],
) -> Result<EngineEntity, QueryError> {
    let Evaluation {
        mut items,
        limits,
        trace,
        unmeasured: _,
    } = evaluation;
    let fail = |code: &str, verdict: String, hint: Option<&str>| {
        Err(QueryError::new(
            code,
            failure_message(verdict, &trace, &limits, hint),
        ))
    };
    let missing = limits::blocking_limits(checks_resolution(steps), &limits);
    if !missing.is_empty() {
        let details: Vec<&str> = missing.iter().map(|limit| limit.detail.as_str()).collect();
        let verdict = format!("Cannot certify a single result: {}.", details.join("; "));
        return fail("not-collected", verdict, None);
    }
    if items.len() > 1 {
        let verdict = format!(
            "Expected one result, got {} after step {} of {}.",
            items.len(),
            trace.len(),
            trace.len()
        );

        let hint = steps.last().map(|step| step.policy().hint);
        return fail("several", verdict, hint);
    }
    match items.pop() {
        Some(item) => Ok(item.into_owned()),
        None => {
            let empty = trace.iter().position(|step| step.count == 0);
            let at = empty.map_or_else(String::new, |i| {
                format!("step {} {}", i + 1, trace[i].label)
            });
            fail(
                "none",
                format!("Expected one result, got 0: {at} found nothing."),
                None,
            )
        }
    }
}
