//! arch-engine's example 06: its recipe and expected answer (`testdata/history-06`, unchanged),
//! over the history its `run.mjs` commits, at the top of a checkout and in its `src` folder.

use std::collections::BTreeMap;

use archlens_core::workspace::model::{ActivityFile, ChangeEvent, HistoryData};
use archlens_engine::graph::Engine;
use archlens_query::EngineQuery;
use archlens_types::EngineSnapshot;
use archlens_types::graph::ProviderOutput;
use serde_json::{Value, json};

use super::history_evidence;

/// `(status, path, renamed from, added and removed lines)`; no counts for a binary file.
type File = (
    &'static str,
    &'static str,
    Option<&'static str>,
    Option<(u64, u64)>,
);

fn history() -> HistoryData {
    let commits: [&[File]; 5] = [
        &[
            ("added", "old.ts", None, Some((1, 0))),
            ("added", "src/reused.txt", None, Some((12, 0))),
        ],
        &[
            ("renamed", "src/middle.ts", Some("old.ts"), Some((0, 0))),
            (
                "renamed",
                "src/distractor.ts",
                Some("src/existing.ts"),
                Some((0, 0)),
            ),
            ("removed", "src/reused.txt", None, Some((0, 12))),
        ],
        &[("renamed", "src/hot.ts", Some("src/middle.ts"), Some((0, 0)))],
        &[
            ("added", "src/calm.ts", None, Some((1, 0))),
            ("added", "src/reused.txt", None, Some((1, 0))),
            ("added", "src/image.bin", None, None),
        ],
        &[
            ("modified", "src/hot.ts", None, Some((2, 0))),
            ("modified", "src/distractor.ts", None, Some((2, 1))),
        ],
    ];
    let events = commits
        .iter()
        .enumerate()
        .map(|(order, files)| ChangeEvent {
            id: Some(format!("c{order}")),
            parent: Some(
                order
                    .checked_sub(1)
                    .map_or("base".into(), |p| format!("c{p}")),
            ),
            order: None,
            subject: None,
            committed_at: None,
            files: files
                .iter()
                .map(|&(status, path, previous, lines)| ActivityFile {
                    path: path.to_string(),
                    previous_path: previous.map(String::from),
                    recorded_path: None,
                    status: status.into(),
                    added: Some(lines.map(|l| l.0)),
                    removed: Some(lines.map(|l| l.1)),
                })
                .collect(),
            broad: None,
            structural: None,
        })
        .collect();
    HistoryData {
        schema_version: 1,
        base: Some("base".into()),
        head: Some("c4".into()),
        policy: None,
        unit: None,
        events,
        complete: None,
        structural_complete: None,
        broad_threshold: None,
        limitations: None,
    }
}

/// The capture at the top of the checkout, or of the folder `prefix` names.
fn head(revision: &str, prefix: &str) -> EngineSnapshot {
    let paths = [
        "src/calm.ts",
        "src/distractor.ts",
        "src/hot.ts",
        "src/image.bin",
        "src/reused.txt",
        "tsconfig.json",
    ];
    EngineSnapshot {
        label: "head".into(),
        revision: Some(revision.into()),
        files: paths
            .iter()
            .filter_map(|path| path.strip_prefix(prefix))
            .map(|path| (path.to_string(), String::new()))
            .collect(),
        links: BTreeMap::new(),
        directories: Vec::new(),
        uncaptured: Vec::new(),
        inventory: Vec::new(),
        fingerprint: String::new(),
    }
}

fn recorded(text: &str) -> Value {
    serde_json::from_str(text).expect("example file")
}

fn engine(output: ProviderOutput, snapshot: &EngineSnapshot) -> Engine {
    crate::engine(snapshot, vec![output])
}

/// Ranked rows and gaps, in the shape `expected.json` states them.
fn ask(output: ProviderOutput, snapshot: &EngineSnapshot) -> (Value, Value) {
    let engine = engine(output, snapshot);
    let recipe = recorded(include_str!("../../testdata/history-06/recent-churn.json"));
    let result = engine.query_all(&recipe).expect("query");
    let items = result.items.iter().map(|item| {
        let attrs = item.attrs.as_ref().expect("attrs");
        json!({
            "file": item.location.file, "line": item.location.line,
            "name": item.name, "churn": attrs["churn"],
        })
    });
    let gaps = result
        .limits
        .iter()
        .map(|limit| json!({"provider": limit.provider, "detail": limit.detail}));
    (items.collect(), gaps.collect())
}

/// In `src/`, `hot.ts` still started as the `old.ts` outside the captured folder.
#[test]
fn example_06_history_answers_at_the_top_and_in_a_folder_of_the_checkout() {
    let expected = recorded(include_str!("../../testdata/history-06/expected.json"));
    let image = "Churn for image.bin is unknown because Git line counts are missing or binary.";
    let subtree_gaps = json!([{"provider": "git-history", "detail": image}]);
    for (prefix, rows, limits) in [
        ("", "history", &expected["historyLimits"]),
        ("src/", "subtreeHistory", &subtree_gaps),
    ] {
        let snapshot = head("c4", prefix);
        let output = history_evidence(&history(), prefix, &snapshot).expect("evidence");
        // `introducedAt` follows both renames back to the first commit.
        let hot = output
            .entities
            .iter()
            .find(|e| e.location.file.ends_with("hot.ts"));
        assert_eq!(
            hot.and_then(|e| e.attrs.as_ref()).expect("hot")["introducedAt"],
            "c0"
        );
        let (items, gaps) = ask(output, &snapshot);
        assert_eq!(items, expected[rows], "prefix {prefix:?}");
        assert_eq!(&gaps, limits, "prefix {prefix:?}");
    }
}

/// Only `src/calm.ts` reaches the `attach`, so the binary file's unknown churn is not its gap.
#[test]
fn an_attach_reports_only_the_gaps_of_the_files_that_reach_it() {
    let snapshot = head("c4", "");
    let output = history_evidence(&history(), "", &snapshot).expect("evidence");
    let query = json!([
        ["repositoryFiles"],
        ["limit", 1],
        ["attach", {"kind": "git-history-by-file", "as": "history"}]
    ]);
    let result = engine(output, &snapshot).query_all(&query).expect("query");
    assert_eq!(result.items[0].location.file, "src/calm.ts");
    assert!(result.limits.is_empty(), "{:#?}", result.limits);
}

#[test]
fn source_glob_ranks_post_add_program_churn_and_excludes_json_data() {
    let mut history = history();
    history
        .events
        .last_mut()
        .expect("head commit")
        .files
        .push(ActivityFile {
            path: "testdata/case.json".to_string(),
            previous_path: None,
            recorded_path: None,
            status: "added".to_string(),
            added: Some(Some(5)),
            removed: Some(Some(0)),
        });
    let mut snapshot = head("c4", "");
    snapshot
        .files
        .insert("testdata/case.json".to_string(), String::new());
    let output = history_evidence(&history, "", &snapshot).expect("evidence");
    let query = json!([
        ["repositoryFiles", "**/*.{ts,rs}"],
        ["attach", {"kind": "git-history-by-file", "as": "history"}],
        ["orderBy", {"attr": "history.churnAfterAddLines", "direction": "desc"}],
        ["limit", 10]
    ]);
    let result = engine(output, &snapshot).query_all(&query).expect("query");
    let files = result
        .items
        .iter()
        .map(|item| item.location.file.as_str())
        .collect::<Vec<_>>();

    assert_eq!(files, ["src/hot.ts", "src/calm.ts"]);
    let hot = result.items[0].attrs.as_ref().expect("hot attributes");
    assert_eq!(hot["history.churnAfterAddLines"], 2);
    assert_eq!(hot["history.laterCommitCount"], 3);
    let calm = result.items[1].attrs.as_ref().expect("calm attributes");
    assert_eq!(calm["history.churnAfterAddLines"], 0);
    assert_eq!(calm["history.laterCommitCount"], 0);
}

#[test]
fn history_limits_reach_query_results_for_first_parent_and_unrecognized_moves() {
    let mut history = history();
    history.limitations = Some(vec![
        "First-parent integration commits, not inferred PRs or independent feature changes."
            .to_string(),
        "File activity follows recorded paths and explicit renames; arbitrary semantic moves and path reuse are not inferred."
            .to_string(),
    ]);
    let snapshot = head("c4", "");
    let output = history_evidence(&history, "", &snapshot).expect("evidence");
    let query = json!([
        ["repositoryFiles"],
        ["attach", {"kind": "git-history-by-file", "as": "history"}]
    ]);
    let result = engine(output, &snapshot).query_all(&query).expect("query");
    let details = result
        .limits
        .iter()
        .map(|limit| limit.detail.as_str())
        .collect::<Vec<_>>();

    assert!(
        details.contains(
            &"First-parent integration commits, not inferred PRs or independent feature changes."
        ),
        "{details:?}"
    );
    assert!(
        details.contains(
            &"File activity follows recorded paths and explicit renames; arbitrary semantic moves and path reuse are not inferred."
        ),
        "{details:?}"
    );
}

#[test]
fn a_history_of_another_revision_ranks_nothing() {
    let snapshot = head("other", "");
    let output = history_evidence(&history(), "", &snapshot).expect("evidence");
    let (items, gaps) = ask(output, &snapshot);
    assert_eq!(items, json!([]));
    assert!(gaps.to_string().contains("another revision"), "{gaps}");
}

#[test]
fn repeated_ids_are_rejected_before_the_engine_can_drop_a_row() {
    let snapshot = head("c4", "");
    let mut output = history_evidence(&history(), "", &snapshot).unwrap();
    output.entities.push(output.entities[0].clone());
    let error = super::SOURCE
        .validate(
            &output,
            &snapshot,
            &Default::default(),
            None,
            &mut Default::default(),
        )
        .unwrap_err();
    assert_eq!(
        error,
        format!("git-history: duplicate row id {}", output.entities[0].id)
    );
}
