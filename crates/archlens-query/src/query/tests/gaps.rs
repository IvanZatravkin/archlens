use archlens_engine::graph::limits::limit;
use archlens_types::EngineLimit;
use archlens_types::graph::attach::{Family, JoinKey};
use archlens_types::graph::{LimitScope, ProviderOutput};
use serde_json::{Value, json};

pub(super) const FAMILIES: [Family; 3] = [
    Family {
        kind: "git-history-by-file",
        provider: "git-history",
        key: JoinKey::File,
        link_roles: &[],
    },
    Family {
        kind: "test-suite",
        provider: "test-results",
        key: JoinKey::File,
        link_roles: &[],
    },
    Family {
        kind: "test-results-by-file",
        provider: "test-results",
        key: JoinKey::File,
        link_roles: &["exercised"],
    },
];

pub(super) struct Case {
    name: &'static str,
    outputs: Vec<ProviderOutput>,
    query: Value,
    expected_ids: &'static [&'static str],
    must_contain: &'static [&'static str],
    must_omit: &'static [&'static str],
}

impl Case {
    pub(super) fn new(
        name: &'static str,
        outputs: Vec<ProviderOutput>,
        query: Value,
        expected_ids: &'static [&'static str],
        must_contain: &'static [&'static str],
        must_omit: &'static [&'static str],
    ) -> Self {
        Self {
            name,
            outputs,
            query,
            expected_ids,
            must_contain,
            must_omit,
        }
    }

    pub(super) fn name(&self) -> &'static str {
        self.name
    }

    pub(super) fn outputs(&self) -> &[ProviderOutput] {
        &self.outputs
    }

    pub(super) fn query(&self) -> &Value {
        &self.query
    }

    pub(super) fn expected_ids(&self) -> &'static [&'static str] {
        self.expected_ids
    }

    pub(super) fn must_contain(&self) -> &'static [&'static str] {
        self.must_contain
    }

    pub(super) fn must_omit(&self) -> &'static [&'static str] {
        self.must_omit
    }
}

pub(super) struct ScopedGaps {
    tests_scoped_gaps: ProviderOutput,
    tests_repository_gap: ProviderOutput,
    tests_with_scoped_hit: ProviderOutput,
}

impl ScopedGaps {
    pub(super) fn tests_scoped_gaps(&self) -> &ProviderOutput {
        &self.tests_scoped_gaps
    }

    pub(super) fn tests_repository_gap(&self) -> &ProviderOutput {
        &self.tests_repository_gap
    }

    pub(super) fn tests_with_scoped_hit(&self) -> &ProviderOutput {
        &self.tests_with_scoped_hit
    }
}

pub(super) fn scoped_gaps(tests_with_hit: ProviderOutput) -> ScopedGaps {
    let tests_scoped_gaps = with_limits(
        test_results(),
        vec![
            scoped_limit(
                "test-results",
                "test-results-by-file",
                Some("src/a.ts"),
                "a-gap",
            ),
            scoped_limit(
                "test-results",
                "test-results-by-file",
                Some("src/history-only.ts"),
                "history-only-gap",
            ),
            scoped_limit(
                "test-results",
                "test-results-by-file",
                Some("src/other.ts"),
                "other-gap",
            ),
        ],
    );
    let tests_repository_gap = with_limits(
        test_results(),
        vec![scoped_limit(
            "test-results",
            "test-results-by-file",
            Some("README.md"),
            "repository-target-gap",
        )],
    );
    let tests_with_scoped_hit = with_limits(
        tests_with_hit,
        vec![
            scoped_limit(
                "test-results",
                "test-results-by-file",
                Some("src/a.ts"),
                "suite-target-gap",
            ),
            scoped_limit(
                "test-results",
                "test-results-by-file",
                Some("src/history-only.ts"),
                "history-only-suite-gap",
            ),
        ],
    );
    ScopedGaps {
        tests_scoped_gaps,
        tests_repository_gap,
        tests_with_scoped_hit,
    }
}

fn test_results() -> ProviderOutput {
    ProviderOutput {
        provider: "test-results".into(),
        collected: ["test-suite".into(), "test-results-by-file".into()].into(),
        ..ProviderOutput::default()
    }
}

pub(super) fn scoped_limit(
    provider: &str,
    family: &str,
    path: Option<&str>,
    detail: &str,
) -> (EngineLimit, LimitScope) {
    (
        limit(provider, "not-collected", detail.into()),
        LimitScope {
            families: vec![family.into()],
            subjects: None,
            paths: path.map(|path| vec![path.into()]),
        },
    )
}

pub(super) fn with_limits(
    mut output: ProviderOutput,
    items: Vec<(EngineLimit, LimitScope)>,
) -> ProviderOutput {
    for (index, (entry, scope)) in items.into_iter().enumerate() {
        output.limit_scopes.insert(index, scope);
        output.limits.push(entry);
    }
    output
}

pub(super) fn bare_opening_case(
    typescript: &ProviderOutput,
    rust: &ProviderOutput,
    scoped: &ScopedGaps,
) -> Case {
    Case::new(
        "bare opening extensions keeps registered and native scoped gaps without typescript noise",
        vec![
            typescript.clone(),
            rust.clone(),
            scoped.tests_scoped_gaps().clone(),
        ],
        json!([["extensions"]]),
        &["rust:lint"],
        &["rust-lint-gap", "a-gap", "history-only-gap", "other-gap"],
        &["typescript"],
    )
}

pub(super) fn repository_target_case(typescript: &ProviderOutput, scoped: &ScopedGaps) -> Case {
    Case::new(
        "forward extension-link target retains scoped owner gap from repository file",
        vec![typescript.clone(), scoped.tests_repository_gap().clone()],
        json!([["repositoryFiles"], ["targets", {"kind": "extension-link", "role": "exercised"}]]),
        &[],
        &["not-collected (test-results)", "repository-target-gap"],
        &["not-collected (repository)", "relation:extension-link"],
    )
}

pub(super) fn suite_target_case(typescript: &ProviderOutput, scoped: &ScopedGaps) -> Case {
    Case::new(
        "unqualified target from test-suite retains test-results-by-file scoped gaps",
        vec![typescript.clone(), scoped.tests_with_scoped_hit().clone()],
        json!([
            ["extensions", {"kind": "test-suite"}],
            ["targets", {"kind": "extension-link"}]
        ]),
        &["module:src/a.ts"],
        &["suite-target-gap"],
        &["history-only-suite-gap", "relation:extension-link"],
    )
}

pub(super) fn supplier_cases(
    typescript: &ProviderOutput,
    history: &ProviderOutput,
    scoped: &ScopedGaps,
) -> Vec<Case> {
    vec![
        Case::new(
            "present exercised supplier keeps reached gap without leaked history scope",
            vec![
                typescript.clone(),
                history.clone(),
                scoped.tests_scoped_gaps().clone(),
            ],
            json!([
                ["extensions", {"kind": "git-history-by-file"}],
                ["where", {"attrs": {"joinKey": "src/a.ts"}}],
                ["join", "head-file"],
                ["sources", {"kind": "extension-link", "role": "exercised"}]
            ]),
            &[],
            &["a-gap"],
            &["history-only-gap", "other-gap", "relation:extension-link"],
        ),
        Case::new(
            "unqualified extension-link includes attached registered supplier family",
            vec![
                typescript.clone(),
                history.clone(),
                scoped.tests_scoped_gaps().clone(),
            ],
            json!([["files", "src/a.ts"], ["sources", {"kind": "extension-link"}]]),
            &[],
            &["a-gap"],
            &["relation:extension-link", "git-history", "typescript"],
        ),
    ]
}
