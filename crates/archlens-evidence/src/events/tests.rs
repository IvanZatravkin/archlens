use archlens_core::model::Location;
use archlens_core::workspace::model::{
    ActivityFile, ChangeEvent, HistoricalEndpoint, HistoryData, StructuralEvent, StructuralEvidence,
};
use archlens_engine::to_engine_snapshot;
use archlens_query::EngineQuery;
use archlens_types::EngineSnapshot;
use serde_json::json;

use super::super::{Capture, Inputs};
use super::{HISTORY_EVENT, HISTORY_FILE_EVENT, SOURCE, history_evidence};

fn file(
    path: &str,
    status: &str,
    added: Option<Option<u64>>,
    removed: Option<Option<u64>>,
) -> ActivityFile {
    ActivityFile {
        path: path.into(),
        previous_path: None,
        recorded_path: None,
        status: status.into(),
        added,
        removed,
    }
}

fn event(
    id: &str,
    parent: &str,
    order: u64,
    subject: &str,
    files: Vec<ActivityFile>,
    structural: Vec<StructuralEvent>,
) -> ChangeEvent {
    ChangeEvent {
        id: Some(id.into()),
        parent: Some(parent.into()),
        order: Some(order),
        subject: Some(subject.into()),
        committed_at: Some(format!("time-{order}")),
        files,
        broad: Some(false),
        structural: Some(structural),
    }
}

fn history() -> HistoryData {
    let structural = StructuralEvent {
        key: "call:caller->callee".into(),
        kind: "call".into(),
        source: HistoricalEndpoint {
            id: "caller".into(),
            file: "src/live.rs".into(),
            name: "caller".into(),
            kind: "function".into(),
        },
        target: HistoricalEndpoint {
            id: "callee".into(),
            file: "src/other.rs".into(),
            name: "callee".into(),
            kind: "function".into(),
        },
        change: "added".into(),
        before_sites: 0,
        after_sites: 1,
        evidence: StructuralEvidence {
            before: Some(Vec::new()),
            after: Some(vec![Location {
                file: "src/live.rs".into(),
                line: 3,
                end_line: 3,
                column: 1,
                end_column: Some(8),
                start: None,
                end: None,
            }]),
        },
    };
    let mut renamed = file("src/live.rs", "renamed", Some(Some(0)), Some(Some(0)));
    renamed.previous_path = Some("src/old.rs".into());
    HistoryData {
        schema_version: 1,
        base: Some("base".into()),
        head: Some("commit-3".into()),
        policy: Some("first-parent".into()),
        unit: Some("commit".into()),
        events: vec![
            event(
                "commit-1",
                "base",
                0,
                "Add, remove, and miss files",
                vec![
                    file("src/old.rs", "added", Some(Some(2)), Some(Some(0))),
                    file("src/gone.rs", "removed", Some(Some(0)), Some(Some(7))),
                    file("src/absent.rs", "modified", None, None),
                ],
                Vec::new(),
            ),
            event(
                "commit-2",
                "commit-1",
                1,
                "Rename old file",
                vec![renamed],
                Vec::new(),
            ),
            event(
                "commit-3",
                "commit-2",
                2,
                "Measure current files",
                vec![
                    file("src/live.rs", "modified", Some(Some(4)), Some(Some(2))),
                    file("src/image.bin", "modified", Some(None), Some(None)),
                ],
                vec![structural],
            ),
        ],
        complete: Some(true),
        structural_complete: Some(true),
        broad_threshold: Some(20),
        limitations: None,
    }
}

fn head(revision: &str) -> EngineSnapshot {
    let mut head = to_engine_snapshot(&Default::default(), &Default::default());
    head.revision = Some(revision.into());
    head.files.insert("live.rs".into(), "fn live() {}".into());
    head.files.insert("image.bin".into(), String::new());
    head
}

fn collect_output(
    history: &HistoryData,
    prefix: &str,
    head: &EngineSnapshot,
) -> archlens_types::graph::ProviderOutput {
    (SOURCE.collect)(&Capture {
        head,
        code: &[],
        inputs: Inputs {
            history: Some((history, prefix)),
            measured: None,
            runtime: None,
            changed: None,
            extra: None,
        },
    })
    .unwrap()
    .unwrap()
}

#[test]
fn one_query_keeps_measured_lines_unknown_counts_and_deleted_file_gaps() {
    let history = history();
    let head = head("commit-3");
    let output = collect_output(&history, "src/", &head);

    assert!(output.collected.contains(HISTORY_EVENT.kind));
    assert!(output.collected.contains(HISTORY_FILE_EVENT.kind));
    let result = super::super::engine(&head, vec![output])
        .query_all(&json!([["extensions"]]))
        .unwrap();
    let event = result
        .items
        .iter()
        .find(|item| {
            item.attrs
                .as_ref()
                .is_some_and(|attrs| attrs["eventId"] == "commit-3" && attrs.get("path").is_none())
        })
        .unwrap();
    let event_attrs = event.attrs.as_ref().unwrap();
    assert_eq!(event_attrs["order"], 2);
    assert_eq!(event_attrs["subject"], "Measure current files");
    let structural: serde_json::Value =
        serde_json::from_str(event_attrs["structuralEvents"].as_str().unwrap()).unwrap();
    assert_eq!(structural[0]["source"]["file"], "live.rs");
    assert_eq!(structural[0]["target"]["file"], "other.rs");
    assert_eq!(structural[0]["evidence"]["after"][0]["file"], "live.rs");

    let file_row = |event_id: &str, path: &str| {
        result
            .items
            .iter()
            .find(|item| {
                item.attrs
                    .as_ref()
                    .is_some_and(|attrs| attrs["eventId"] == event_id && attrs["path"] == path)
            })
            .unwrap_or_else(|| panic!("missing file event {event_id} for {path}"))
    };
    let live = file_row("commit-3", "live.rs");
    let live_attrs = live.attrs.as_ref().unwrap();
    assert_eq!(live_attrs["joinKey"], "live.rs");
    assert_eq!(live_attrs["addedLines"], 4);
    assert_eq!(live_attrs["removedLines"], 2);

    let binary = file_row("commit-3", "image.bin");
    let binary_attrs = binary.attrs.as_ref().unwrap();
    assert_eq!(binary_attrs["joinKey"], "image.bin");
    assert!(binary_attrs.get("addedLines").is_none());
    assert!(binary_attrs.get("removedLines").is_none());
    assert_eq!(binary_attrs["addedLinesState"], "unavailable");
    assert_eq!(binary_attrs["removedLinesState"], "unavailable");

    let deleted = file_row("commit-1", "gone.rs");
    let deleted_attrs = deleted.attrs.as_ref().unwrap();
    assert!(deleted_attrs.get("joinKey").is_none());
    assert_eq!(deleted_attrs["removedLines"], 7);
    let absent = file_row("commit-1", "absent.rs");
    let absent_attrs = absent.attrs.as_ref().unwrap();
    assert!(absent_attrs.get("joinKey").is_none());
    assert!(absent_attrs.get("addedLines").is_none());
    assert_eq!(absent_attrs["addedLinesState"], "not-recorded");
    let renamed = file_row("commit-2", "live.rs");
    let renamed_attrs = renamed.attrs.as_ref().unwrap();
    assert_eq!(renamed_attrs["joinKey"], "live.rs");
    assert_eq!(renamed_attrs["previousPath"], "old.rs");
    assert!(result.limits.iter().any(|limit| {
        limit.detail.contains("image.bin") && limit.detail.contains("addedLines")
    }));
    assert!(result.limits.iter().any(|limit| {
        limit.detail.contains("gone.rs") && limit.detail.contains("no verified head-file link")
    }));
    assert!(result.limits.iter().any(|limit| {
        limit.detail.contains("absent.rs") && limit.detail.contains("addedLines")
    }));
    assert!(
        result
            .limits
            .iter()
            .any(|limit| limit.detail.contains("History event commit-3"))
    );
}

#[test]
fn incomplete_history_keeps_known_events_and_names_the_missing_scope() {
    let mut history = history();
    history.complete = Some(false);
    history.limitations = Some(vec!["The selected interval is partial.".into()]);
    let head = head("commit-3");
    let output = collect_output(&history, "src/", &head);

    assert!(!output.entities.is_empty());
    assert!(
        output
            .limits
            .iter()
            .any(|limit| limit.detail.contains("incomplete") && limit.detail.contains("partial"))
    );
}

#[test]
fn stale_revisions_and_broken_first_parent_chains_do_not_produce_rows() {
    let history = history();
    let stale = head("other");
    let output = collect_output(&history, "src/", &stale);
    assert!(output.entities.is_empty());
    assert!(
        output
            .limits
            .iter()
            .any(|limit| limit.detail.contains("another revision"))
    );

    let mut broken = history;
    broken.events[1].parent = Some("wrong-parent".into());
    assert!(
        history_evidence(&broken, "src/", &head("commit-3"))
            .unwrap_err()
            .contains("first-parent chain")
    );
}
