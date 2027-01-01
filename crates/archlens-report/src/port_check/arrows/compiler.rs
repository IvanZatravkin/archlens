use super::{Pair, TsAnswers};
use crate::check_host::CheckHost;
use crate::ts_assignability::{TsAssignabilityCheck, TsAssignabilityOutcome};
use archlens_report_model::records::FlowSide;

pub(super) fn ask_compiler<'host>(
    host: Option<&'host mut dyn CheckHost>,
    pairs: &[Pair],
) -> (Option<&'host mut dyn CheckHost>, TsAnswers) {
    let mut answers = TsAnswers {
        unavailable: host.is_none(),
        ..TsAnswers::default()
    };
    let Some(host) = host else {
        return (None, answers);
    };
    for side in [FlowSide::Base, FlowSide::Head] {
        let checks: Vec<TsAssignabilityCheck> = pairs
            .iter()
            .filter(|pair| pair.side == side)
            .filter_map(Pair::ts_check)
            .collect();
        if checks.is_empty() {
            continue;
        }
        match host.check_ts_pairs(side, &checks) {
            Some(outcomes) => answers.outcomes.extend(
                outcomes
                    .into_iter()
                    .map(|outcome| (outcome_key(&outcome).to_string(), outcome)),
            ),
            None => answers.unavailable = true,
        }
    }
    (Some(host), answers)
}

fn outcome_key(outcome: &TsAssignabilityOutcome) -> &str {
    match outcome {
        TsAssignabilityOutcome::Assignable { key, .. }
        | TsAssignabilityOutcome::NotAssignable { key, .. }
        | TsAssignabilityOutcome::NotChecked { key, .. } => key,
    }
}
