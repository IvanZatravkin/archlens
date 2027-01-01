//! The authored `outcomes` section: measured test suites and gates paired across the two sides.

mod pairing;

use pairing::pair_source;
pub use pairing::{OutcomeEntry, PairedOutcomeEntry, explicit_suite_of, suite_key_of};

use archlens_core::connectors::model::ConnectorResult;
use archlens_core::{MeasuredSideResult, Sides, as_measured_list, js};
use indexmap::IndexSet;

use super::Checked;
use crate::checker::Checker;
use crate::checker::keys::{Kind, prop};
use archlens_report_model::doc::Raw;
use archlens_report_model::js_raw::js_string;
use archlens_report_model::sections::OutcomeSource;

const FORBIDDEN_OUTCOME_KEYS: [&str; 14] = [
    "passed", "failed", "skipped", "status", "before", "after", "change", "verdict", "result",
    "results", "pass", "fail", "rows", "score",
];

fn forbidden(key: &str) -> Option<String> {
    (FORBIDDEN_OUTCOME_KEYS.contains(&key) || key=="ok").then(|| format!(
                    "key \"{key}\" is forbidden in outcomes: pass/fail values are never authored; they come from measured test-results and gates"
))
}
pub(in crate::sections) const KEYS: Option<Kind> = Some(Kind::Section {
    captions: &["title", "caption"],
    fields: &["sources", "suites", "gates"],
    forbidden: Some(forbidden),
});

fn owned_side<F: Clone>(
    sides: Option<&Sides<MeasuredSideResult<F>>>,
    base: bool,
) -> Vec<ConnectorResult<F>> {
    let side = sides.and_then(|s| {
        if base {
            s.base.as_ref()
        } else {
            s.head.as_ref()
        }
    });
    as_measured_list(side).into_iter().cloned().collect()
}

/// The authored ids that select rows: the nonblank strings of a list.
fn valid_featured(authored: Option<&Raw>) -> Option<Vec<String>> {
    let list = authored?.as_list()?;
    Some(
        list.items
            .iter()
            .filter_map(Raw::as_str)
            .filter(|id| !js::js_trim(id).is_empty())
            .map(str::to_string)
            .collect(),
    )
}

impl Checker<'_> {
    pub(super) fn check_outcomes(&mut self, outcomes: &Raw) -> Checked {
        let mut checked = Checked::new();
        if outcomes.as_map().is_none() {
            self.failed("outcomes", "outcomes must be a mapping");
            return checked;
        }
        let all = OutcomeSource::ALL.iter().map(|s| s.as_str());
        let sources = prop(outcomes, "sources")
            .and_then(Raw::as_list)
            .filter(|l| !l.items.is_empty());
        let Some(sources) = sources else {
            let names = all.collect::<Vec<_>>().join(" and/or ");
            self.failed(
                "outcomes",
                format!("sources must be a nonempty list of {names}"),
            );
            return checked;
        };
        let mut selected: IndexSet<OutcomeSource> = IndexSet::new();
        for source in &sources.items {
            let known = OutcomeSource::ALL
                .iter()
                .find(|s| source.as_str() == Some(s.as_str()));
            let name = js_string(Some(source));
            let Some(&known) = known else {
                let names: Vec<&str> = OutcomeSource::ALL.iter().map(|s| s.as_str()).collect();
                let message = format!(
                    "sources entries must be one of {} (got {name})",
                    names.join(", ")
                );
                self.failed("outcomes", message);
                continue;
            };
            if !selected.insert(known) {
                let message = format!("duplicate source \"{name}\" in outcomes.sources");
                self.failed("outcomes", message);
            }
        }

        let data = self.facts.data;
        let base_tests = owned_side(data.test_results.as_ref(), true);
        let head_tests = owned_side(data.test_results.as_ref(), false);
        let tests = || base_tests.iter().chain(&head_tests);
        let known = tests()
            .filter_map(|r| r.facts.as_ref())
            .flat_map(|f| f.suites.iter().map(|s| s.file.as_str()))
            .collect();
        self.check_featured_ids(
            "suites",
            OutcomeSource::TestResults,
            prop(outcomes, "suites"),
            &selected,
            &known,
            tests().any(|r| r.facts.is_some()),
        );
        let base_gates = owned_side(data.gates.as_ref(), true);
        let head_gates = owned_side(data.gates.as_ref(), false);
        let gates = || base_gates.iter().chain(&head_gates);
        let known = gates()
            .filter_map(|r| r.facts.as_ref())
            .flat_map(|f| f.gates.iter().map(|g| g.id.as_str()))
            .collect();
        self.check_featured_ids(
            "gates",
            OutcomeSource::Gates,
            prop(outcomes, "gates"),
            &selected,
            &known,
            gates().any(|r| r.facts.is_some()),
        );

        if selected.contains(&OutcomeSource::TestResults) {
            let featured = valid_featured(prop(outcomes, "suites"));
            let paired = pair_source(
                OutcomeSource::TestResults,
                &base_tests,
                &head_tests,
                featured.as_deref(),
            );
            self.keep_outcomes(&mut checked, OutcomeSource::TestResults, paired);
        }
        if selected.contains(&OutcomeSource::Gates) {
            let featured = valid_featured(prop(outcomes, "gates"));
            let paired = pair_source(
                OutcomeSource::Gates,
                &base_gates,
                &head_gates,
                featured.as_deref(),
            );
            self.keep_outcomes(&mut checked, OutcomeSource::Gates, paired);
        }

        if !self.has_failure(|what| what == "outcomes") {
            let names: Vec<&str> = selected.iter().map(|s| s.as_str()).collect();
            self.passed(
                "outcomes",
                format!("outcomes bound to {}", names.join(" + ")),
            );
        }
        checked
    }

    fn keep_outcomes(
        &mut self,
        checked: &mut Checked,
        source: OutcomeSource,
        (pairs, problems): (Vec<PairedOutcomeEntry>, Vec<String>),
    ) {
        for problem in problems {
            self.failed("outcomes", problem);
        }
        checked.insert(source, pairs);
    }

    fn check_featured_ids(
        &mut self,
        field: &str,
        required: OutcomeSource,
        authored: Option<&Raw>,
        selected: &IndexSet<OutcomeSource>,
        known: &IndexSet<&str>,
        any_facts: bool,
    ) {
        let Some(authored) = authored else { return };
        let required_name = required.as_str();
        if !selected.contains(&required) {
            let message = format!("{field} requires \"{required_name}\" in outcomes.sources");
            self.failed("outcomes", message);
            return;
        }
        let Some(ids) = authored.as_list() else {
            let message = format!("{field} must be an array of nonempty strings");
            self.failed("outcomes", message);
            return;
        };
        let mut seen = IndexSet::new();
        for id in &ids.items {
            let Some(id) = id.as_str().filter(|id| !js::js_trim(id).is_empty()) else {
                let message = format!("{field} entries must be nonempty strings");
                self.failed("outcomes", message);
                continue;
            };
            if !seen.insert(id) {
                let message = format!("duplicate id \"{id}\" in outcomes.{field}");
                self.failed("outcomes", message);
                continue;
            }
            if any_facts && !known.contains(id) {
                let noun = if field == "suites" { "suite" } else { "gate" };
                let message = format!("{noun} \"{id}\" not found in base or head {required_name}");
                self.failed("outcomes", message);
            }
        }
    }
}
