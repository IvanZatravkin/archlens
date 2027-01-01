//! Test suite outcomes and the explicitly mapped files they exercise.

use std::collections::{HashMap, HashSet};

use super::{Capture, Needs, Source, file_location, gap};
use archlens_core::model::as_measured_list;
use archlens_engine::graph::limits::{listed_files, repository_file_id};
use archlens_types::graph::ProviderOutput;
use archlens_types::graph::attach::{Family, JoinKey};

mod rows;

const TEST_SUITE: Family = Family {
    provider: "test-results",
    kind: "test-suite",
    key: JoinKey::File,
    link_roles: &[],
};
const TEST_RESULTS_BY_FILE: Family = Family {
    provider: "test-results",
    kind: "test-results-by-file",
    key: JoinKey::File,
    link_roles: &["exercised"],
};

pub(super) const SOURCE: Source = Source {
    families: &[TEST_SUITE, TEST_RESULTS_BY_FILE],
    collect,
};

pub(super) const NEEDS: Needs = Needs {
    history: false,
    changes: false,
    measurements: true,
    code: false,
    on_request: true,
};

fn suite_id(result_index: usize, suite_index: usize) -> String {
    format!("{}:suite:{result_index}:{suite_index}", TEST_SUITE.provider)
}

fn exercised_target(code: &[ProviderOutput]) -> impl Fn(&str) -> Option<String> + '_ {
    let mut modules = HashMap::new();
    let mut id_counts = HashMap::new();
    for entity in code.iter().flat_map(|provider| &provider.entities) {
        *id_counts.entry(entity.id.as_str()).or_insert(0usize) += 1;
        if entity.kind == "module" {
            modules
                .entry(entity.location.file.as_str())
                .and_modify(|id| *id = None)
                .or_insert(Some(entity.id.as_str()));
        }
    }
    move |path| match modules.get(path) {
        Some(Some(id)) if id_counts[*id] == 1 => Some((*id).to_owned()),
        Some(_) => None,
        None => {
            let id = repository_file_id(path);
            (!id_counts.contains_key(id.as_str())).then_some(id)
        }
    }
}

fn collect(capture: &Capture<'_>) -> Result<Option<ProviderOutput>, String> {
    let results = as_measured_list(
        capture
            .inputs
            .measured
            .and_then(|measured| measured.test_results.as_ref())
            .and_then(|sides| sides.head.as_ref()),
    );
    if results.is_empty() {
        return Ok(None);
    }

    let files: HashSet<String> = listed_files(capture.head)
        .into_iter()
        .map(str::to_owned)
        .collect();
    let target = exercised_target(capture.code);
    let mut output = ProviderOutput {
        provider: TEST_SUITE.provider.into(),
        ..ProviderOutput::default()
    };
    let mut summaries = rows::FileSummaries::default();

    for (result_index, result) in results.into_iter().enumerate() {
        let Some(facts) = result.facts.as_ref() else {
            let suite = result
                .checks
                .inputs
                .iter()
                .find_map(|input| input.suite.as_deref())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("input {}", result_index + 1));
            gap(
                &mut output,
                SOURCE.families,
                None,
                None,
                format!(
                    "Test results for {suite} have no verified facts. {}",
                    result.status_lines.join(" ")
                ),
            );
            continue;
        };

        if !capture.matches_revision(result) {
            let suites = facts
                .suites
                .iter()
                .map(|suite| suite.file.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            let suites = if suites.is_empty() {
                result
                    .checks
                    .inputs
                    .iter()
                    .find_map(|input| input.suite.as_deref())
                    .unwrap_or("unnamed input")
            } else {
                &suites
            };
            gap(
                &mut output,
                SOURCE.families,
                None,
                None,
                format!(
                    "Test results for suite(s) {suites} were rejected because their revision does not match this capture. {}",
                    result.status_lines.join(" ")
                ),
            );
            continue;
        }

        output.collected.insert(TEST_SUITE.kind.into());
        if facts.mapping_available {
            output.collected.insert(TEST_RESULTS_BY_FILE.kind.into());
        }
        let mismatched: HashSet<_> = result
            .checks
            .content
            .mismatched_files
            .iter()
            .flatten()
            .map(String::as_str)
            .collect();
        let verified_files = rows::VerifiedFiles::new(&files, &mismatched, &target);

        rows::emit_verified_suites(
            &mut output,
            result_index,
            facts,
            &verified_files,
            &mut summaries,
        );
    }

    rows::emit_file_summaries(&mut output, summaries);

    Ok(Some(output))
}

#[cfg(test)]
mod checks;
