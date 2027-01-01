use archlens_core::js::{js_trim, locale_compare};
use indexmap::IndexMap;
use serde_json::Value;

use super::input::{
    Captured, duration, filled, is_object, line_number, list, resolve_repo_path, text,
};
use crate::formats::model::{TestCaseFact, TestSuiteFact};

#[derive(Default)]
struct SuiteTests {
    tests: Vec<TestCaseFact>,
    missing_duration: bool,
}

impl SuiteTests {
    fn record_duration(&mut self, result: &Value) -> f64 {
        let elapsed = duration(result.get("duration"));
        self.missing_duration |= elapsed.is_none();
        elapsed.unwrap_or(0.0)
    }
}

/// Counts the statuses of one suite's tests; `raw_failed` marks a suite that failed as a whole.
fn suite_fact(
    file: String,
    suite: SuiteTests,
    elapsed: Option<f64>,
    raw_failed: bool,
) -> TestSuiteFact {
    let tests = suite.tests;
    let duration_ms =
        elapsed.unwrap_or_else(|| tests.iter().fold(0.0, |sum, t| sum + t.duration_ms));
    let duration_complete = duration_ms.is_finite()
        && (elapsed.is_some() || (!tests.is_empty() && !suite.missing_duration));
    let count = |status: &str| tests.iter().filter(|t| t.status == status).count() as u64;
    let (passed, failed, skipped) = (count("passed"), count("failed"), count("skipped"));
    let status = if failed > 0 || raw_failed {
        "failed"
    } else if passed > 0 {
        "passed"
    } else {
        "skipped"
    };
    TestSuiteFact {
        file,
        status: status.to_string(),
        duration_ms,
        duration_complete,
        total_tests: tests.len() as u64,
        passed_tests: passed,
        failed_tests: failed,
        skipped_tests: skipped,
        tests,
        exercised_files: None,
    }
}

pub(super) fn parse_jest_results(
    raw_suites: &[Value],
    root_dir: Option<&str>,
    captured: &Captured,
) -> Result<(Vec<TestSuiteFact>, f64), String> {
    let mut suites = Vec::new();
    let mut total_duration = 0.0;
    for raw in raw_suites {
        let Some(name) = text(raw, "name") else {
            return Err("Invalid Jest testResult entry".to_string());
        };
        let file = resolve_repo_path(name, root_dir, captured);
        let mut suite = SuiteTests::default();
        for a in list(raw, "assertionResults") {
            let duration_ms = suite.record_duration(a);
            if !is_object(a) {
                continue;
            }
            #[expect(
                clippy::manual_unwrap_or,
                reason = "statuses other than passed or failed must fall back to skipped"
            )]
            let status = match text(a, "status") {
                Some(status @ ("passed" | "failed")) => status,
                _ => "skipped",
            };
            let name = text(a, "fullName")
                .filter(|n| !js_trim(n).is_empty())
                .or_else(|| text(a, "title"))
                .unwrap_or("unnamed test");
            suite.tests.push(TestCaseFact {
                name: name.to_string(),
                file: file.clone(),
                line: line_number(a.get("location").and_then(|l| l.get("line"))),
                status: status.to_string(),
                duration_ms,
                failure_messages: list(a, "failureMessages")
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect(),
            });
        }

        let raw_failed = text(raw, "status") == Some("failed");
        if suite.tests.is_empty()
            && raw_failed
            && let Some(message) = text(raw, "message").filter(|m| !js_trim(m).is_empty())
        {
            suite.missing_duration = true;
            suite.tests.push(TestCaseFact {
                name: format!("{file} (suite error)"),
                file: file.clone(),
                line: None,
                status: "failed".to_string(),
                duration_ms: 0.0,
                failure_messages: vec![message.to_string()],
            });
        }

        let time = |key: &str| raw.get(key).and_then(Value::as_f64);
        let elapsed = match (time("startTime"), time("endTime")) {
            (Some(start), Some(end)) if end >= start => Some(end - start),
            _ => None,
        };
        let fact = suite_fact(file, suite, elapsed, raw_failed);
        total_duration += fact.duration_ms;
        suites.push(fact);
    }
    Ok((suites, total_duration))
}

fn collect_playwright_tests(
    suite: &Value,
    inherited_file: Option<&str>,
    title_prefix: &[String],
    root_dir: Option<&str>,
    captured: &Captured,
    by_file: &mut IndexMap<String, SuiteTests>,
) {
    let suite_file = filled(suite, "file").or(inherited_file);
    let mut prefix = title_prefix.to_vec();
    if let Some(title) = filled(suite, "title").filter(|&t| Some(t) != suite_file) {
        prefix.push(title.to_string());
    }

    for spec in list(suite, "specs").iter().filter(|s| is_object(s)) {
        let raw_file = filled(spec, "file").or(suite_file).unwrap_or("unknown");
        let file = resolve_repo_path(raw_file, root_dir, captured);
        let spec_line = line_number(spec.get("line"));
        let mut full_name = prefix.clone();
        full_name.push(text(spec, "title").unwrap_or("unnamed spec").to_string());
        let full_name = full_name.join(" > ");

        let group = by_file.entry(file.clone()).or_default();
        let tests = list(spec, "tests");
        group.missing_duration |= tests.is_empty();
        for test in tests {
            let results = list(test, "results");
            group.missing_duration |= results.is_empty();
            if !is_object(test) {
                continue;
            }
            let project =
                filled(test, "projectName").map_or_else(String::new, |p| format!(" [{p}]"));
            let mut duration_ms = 0.0;
            let mut messages: Vec<String> = Vec::new();
            let mut error_line = None;
            for result in results {
                duration_ms += group.record_duration(result);
                let error = result.get("error");
                if let Some(message) = error.and_then(|e| text(e, "message")) {
                    messages.push(message.to_string());
                }
                error_line = error_line.or_else(|| {
                    line_number(
                        error
                            .and_then(|e| e.get("location"))
                            .and_then(|l| l.get("line")),
                    )
                });
                for message in list(result, "errors")
                    .iter()
                    .filter_map(|e| text(e, "message"))
                {
                    if !messages.iter().any(|m| m == message) {
                        messages.push(message.to_string());
                    }
                }
            }
            let status = match text(test, "status") {
                Some("unexpected") => "failed",
                Some("skipped") => "skipped",
                _ => "passed",
            };
            group.tests.push(TestCaseFact {
                name: format!("{full_name}{project}"),
                file: file.clone(),
                line: error_line.or(spec_line),
                status: status.to_string(),
                duration_ms,
                failure_messages: if status == "failed" {
                    messages
                } else {
                    Vec::new()
                },
            });
        }
    }

    for child in list(suite, "suites").iter().filter(|c| is_object(c)) {
        collect_playwright_tests(child, suite_file, &prefix, root_dir, captured, by_file);
    }
}

pub(super) fn parse_playwright_results(
    obj: &Value,
    root_dir: Option<&str>,
    captured: &Captured,
) -> Result<(Vec<TestSuiteFact>, f64), String> {
    let mut by_file = IndexMap::new();
    for suite in list(obj, "suites") {
        if !is_object(suite) {
            return Err("Invalid Playwright suite entry".to_string());
        }
        collect_playwright_tests(suite, None, &[], root_dir, captured, &mut by_file);
    }

    by_file.sort_by(|a, _, b, _| locale_compare(a, b));
    let mut sum_duration = 0.0;
    let suites = by_file
        .into_iter()
        .filter(|(_, group)| !group.tests.is_empty())
        .map(|(file, tests)| {
            let fact = suite_fact(file, tests, None, false);
            sum_duration += fact.duration_ms;
            fact
        })
        .collect();
    let total = duration(obj.get("stats").and_then(|s| s.get("duration"))).unwrap_or(sum_duration);
    Ok((suites, total))
}
