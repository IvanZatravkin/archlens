use archlens_engine::graph::Engine;
use archlens_engine::graph::limits::repository_file_id;
use archlens_engine::graph::unavailable::collect_output;
use archlens_types::graph::{ProviderOutput, SnapshotFacts};
use archlens_types::{EngineEntity, EngineRelation};
use serde_json::{Value, json};

use super::super::{EngineQuery, referenced_families, requested_families};
use super::gaps::{self, Case, FAMILIES};
use super::snapshot;

struct ProviderFixtures {
    typescript: ProviderOutput,
    rust: ProviderOutput,
    history: ProviderOutput,
    tests_with_hit: ProviderOutput,
    tests_readme: ProviderOutput,
    scoped: gaps::ScopedGaps,
    facts: SnapshotFacts,
}

pub(super) fn assert_extension_queries() {
    let providers = provider_fixtures();
    let cases = cases(&providers);
    assert_query_cases(&cases, &providers.facts);
    assert_demand_cases();
}

fn provider_fixtures() -> ProviderFixtures {
    let typescript = typescript_provider();
    let rust = rust_provider();
    let history = history_provider();
    let facts = repository_facts();
    let (tests_with_hit, tests_readme) = test_outputs();
    let scoped = gaps::scoped_gaps(tests_with_hit.clone());
    ProviderFixtures {
        typescript,
        rust,
        history,
        tests_with_hit,
        tests_readme,
        scoped,
        facts,
    }
}

fn entity(
    id: &str,
    kind: &str,
    subkind: &str,
    provider: &str,
    file: &str,
    attrs: Value,
) -> EngineEntity {
    serde_json::from_value::<EngineEntity>(json!({
        "id": id,
        "kind": kind,
        "subkind": subkind,
        "provider": provider,
        "name": id,
        "location": {"file": file, "line": 1, "column": 1},
        "certainty": "syntax",
        "attrs": attrs,
    }))
    .expect("entity")
}

fn link(from: &str, to: &str, role: &str) -> EngineRelation {
    serde_json::from_value(json!({
        "kind": "extension-link",
        "from": from,
        "to": to,
        "provider": "test-results",
        "location": {"file": "src/a.ts", "line": 1, "column": 1},
        "certainty": "measured",
        "resolved": true,
        "attrs": {"role": role},
    }))
    .expect("relation")
}

fn typescript_provider() -> ProviderOutput {
    ProviderOutput {
        provider: "typescript".into(),
        entities: vec![entity(
            "module:src/a.ts",
            "module",
            "ts",
            "typescript",
            "src/a.ts",
            json!({}),
        )],
        collected: ["module".into(), "declaration".into()].into(),
        ..ProviderOutput::default()
    }
}

fn rust_provider() -> ProviderOutput {
    gaps::with_limits(
        ProviderOutput {
            provider: "rust".into(),
            entities: vec![entity(
                "rust:lint",
                "extension",
                "cargo-lint",
                "rust",
                "src/lib.rs",
                json!({}),
            )],
            collected: ["extension".into()].into(),
            ..ProviderOutput::default()
        },
        vec![gaps::scoped_limit(
            "rust",
            "extension:cargo-lint",
            None,
            "rust-lint-gap",
        )],
    )
}

fn history_provider() -> ProviderOutput {
    ProviderOutput {
        provider: "git-history".into(),
        entities: vec![
            entity(
                "git-history:a",
                "extension",
                "git-history-by-file",
                "git-history",
                "src/a.ts",
                json!({"joinKey": "src/a.ts"}),
            ),
            entity(
                "git-history:other",
                "extension",
                "git-history-by-file",
                "git-history",
                "src/history-only.ts",
                json!({"joinKey": "src/history-only.ts"}),
            ),
        ],
        collected: ["git-history-by-file".into()].into(),
        ..ProviderOutput::default()
    }
}

fn repository_facts() -> SnapshotFacts {
    let readme = entity(
        &repository_file_id("README.md"),
        "file",
        "md",
        "repository",
        "README.md",
        json!({"captured": true}),
    );
    let history_file = entity(
        &repository_file_id("src/history-only.ts"),
        "file",
        "ts",
        "repository",
        "src/history-only.ts",
        json!({"captured": true}),
    );
    SnapshotFacts {
        repository_files: Some(vec![readme, history_file]),
        ..SnapshotFacts::default()
    }
}

fn test_outputs() -> (ProviderOutput, ProviderOutput) {
    let suite = entity(
        "test-results:suite:0",
        "extension",
        "test-suite",
        "test-results",
        "tests/a.test.ts",
        json!({}),
    );
    let tests_with_hit = ProviderOutput {
        entities: vec![suite],
        relations: vec![link("test-results:suite:0", "module:src/a.ts", "exercised")],
        ..test_results()
    };
    let tests_readme = ProviderOutput {
        relations: vec![link(
            &repository_file_id("README.md"),
            "module:src/a.ts",
            "exercised",
        )],
        ..test_results()
    };
    (tests_with_hit, tests_readme)
}

fn test_results() -> ProviderOutput {
    ProviderOutput {
        provider: "test-results".into(),
        collected: ["test-suite".into(), "test-results-by-file".into()].into(),
        ..ProviderOutput::default()
    }
}

fn cases(providers: &ProviderFixtures) -> Vec<Case> {
    let mut cases = vec![
        native_probe_case(providers),
        gaps::bare_opening_case(&providers.typescript, &providers.rust, &providers.scoped),
        unowned_target_case(providers),
        gaps::repository_target_case(&providers.typescript, &providers.scoped),
        gaps::suite_target_case(&providers.typescript, &providers.scoped),
    ];
    cases.extend(role_cases(providers));
    cases.push(absent_supplier_case(providers));
    cases.extend(gaps::supplier_cases(
        &providers.typescript,
        &providers.history,
        &providers.scoped,
    ));
    cases.push(repository_fallback_case(providers));
    cases
}

fn native_probe_case(providers: &ProviderFixtures) -> Case {
    Case::new(
        "bare extensions reports a failed native supplier even without collected families",
        vec![
            providers.typescript.clone(),
            collect_output(
                &mut archlens_lang_rust::graph::rust::RustProvider,
                &snapshot(&json!({
                    "files": {"Cargo.toml": "[workspace]\nmembers = [\"{a\"]"},
                    "uncaptured": [],
                })),
            ),
        ],
        json!([["extensions"]]),
        &[],
        &["parse-error (rust): Invalid source glob"],
        &["typescript"],
    )
}

fn unowned_target_case(providers: &ProviderFixtures) -> Case {
    Case::new(
        "forward extension-link target attributes absent owner gap to test-results",
        vec![providers.typescript.clone()],
        json!([["repositoryFiles"], ["targets", {"kind": "extension-link", "role": "exercised"}]]),
        &[],
        &[
            "not-collected (test-results)",
            "test-results collects no test-results-by-file facts",
        ],
        &[
            "not-collected (repository)",
            "repository collects no relation:extension-link",
        ],
    )
}

fn role_cases(providers: &ProviderFixtures) -> Vec<Case> {
    vec![
        Case::new(
            "explicit exercised role hits suite",
            vec![
                providers.typescript.clone(),
                providers.history.clone(),
                providers.tests_with_hit.clone(),
            ],
            json!([["files", "src/a.ts"], ["sources", {"kind": "extension-link", "role": "exercised"}]]),
            &["test-results:suite:0"],
            &[],
            &["not-collected", "relation:extension-link"],
        ),
        Case::new(
            "unknown role stays valid and blames no provider",
            vec![
                providers.typescript.clone(),
                providers.history.clone(),
                providers.tests_with_hit.clone(),
            ],
            json!([["files", "src/a.ts"], ["sources", {"kind": "extension-link", "role": "unknown"}]]),
            &[],
            &[],
            &["typescript", "git-history", "test-results", "repository"],
        ),
    ]
}

fn absent_supplier_case(providers: &ProviderFixtures) -> Case {
    Case::new(
        "absent exercised supplier after history join blames test-results only",
        vec![providers.typescript.clone(), providers.history.clone()],
        json!([
            ["extensions", {"kind": "git-history-by-file"}],
            ["join", "head-file"],
            ["sources", {"kind": "extension-link", "role": "exercised"}]
        ]),
        &[],
        &["test-results collects no test-results-by-file facts"],
        &["git-history", "typescript", "repository"],
    )
}

fn repository_fallback_case(providers: &ProviderFixtures) -> Case {
    Case::new(
        "reverse extension-link falls back to repository:file:README.md",
        vec![providers.typescript.clone(), providers.tests_readme.clone()],
        json!([["files", "src/a.ts"], ["sources", {"kind": "extension-link", "role": "exercised"}]]),
        &["repository:file:README.md"],
        &[],
        &["not-collected", "relation:extension-link"],
    )
}

fn assert_query_cases(cases: &[Case], facts: &SnapshotFacts) {
    for case in cases {
        assert_query_case(case, facts);
    }
}

fn assert_query_case(case: &Case, facts: &SnapshotFacts) {
    let engine = Engine::new(case.outputs().to_vec(), facts.clone()).with_families(FAMILIES);
    let query_result = engine.query_all(case.query());
    let name = case.name();
    let result = query_result.expect(name);
    let ids: Vec<&str> = result.items.iter().map(|item| item.id.as_str()).collect();
    assert_eq!(ids.as_slice(), case.expected_ids(), "{}", case.name());
    if case.name() == "reverse extension-link falls back to repository:file:README.md" {
        assert_eq!(result.items[0].provider, "repository", "{}", case.name());
    }
    let details: Vec<String> = result
        .limits
        .iter()
        .map(|limit| format!("{} ({}): {}", limit.kind, limit.provider, limit.detail))
        .collect();
    assert_limit_details(case, &details);
}

fn assert_limit_details(case: &Case, details: &[String]) {
    for needle in case.must_contain() {
        assert!(
            details.iter().any(|detail| detail.contains(needle)),
            "{}: missing {needle:?} in {details:?}",
            case.name()
        );
    }
    for needle in case.must_omit() {
        assert!(
            details.iter().all(|detail| !detail.contains(needle)),
            "{}: unexpected {needle:?} in {details:?}",
            case.name()
        );
    }
}

fn assert_demand_cases() {
    let history = json!([["extensions", {"kind":"git-history-by-file"}]]);
    let plan = super::super::batch_collection(&FAMILIES, &history).unwrap();
    assert!(!plan.repository_files);

    let demand_cases = [
        (
            json!([["sources", {"kind": "extension-link", "role": "exercised"}]]),
            vec!["test-results-by-file"],
            false,
        ),
        (
            json!([["repositoryFiles"], ["targets", {"kind": "extension-link", "role": "exercised"}]]),
            vec!["test-results-by-file"],
            true,
        ),
        (
            json!([["repositoryFiles"], ["sources", {"kind": "extension-link", "role": "unknown"}]]),
            vec![],
            true,
        ),
        (
            json!([["repositoryFiles"], ["sources", {"kind": "extension-link"}]]),
            vec![],
            true,
        ),
        (json!([["repositoryFiles"], ["sources"]]), vec![], true),
        (json!([["repositoryFiles"], ["targets"]]), vec![], true),
    ];
    for (query, expected, validate) in demand_cases {
        let found: Vec<&str> = referenced_families(&FAMILIES, &query)
            .into_iter()
            .map(|family| family.kind)
            .collect();
        assert_eq!(found, expected, "referenced {query}");
        if validate {
            let requested: Vec<&str> = requested_families(&FAMILIES, &query)
                .expect("valid demand query")
                .into_iter()
                .map(|family| family.kind)
                .collect();
            assert_eq!(requested, expected, "requested {query}");
        }
    }
}
