use std::collections::HashSet;

use archlens_query::EngineQuery;
use archlens_types::EngineSnapshot;
use serde_json::json;

use super::SOURCE;
use crate::{
    ActivityCommit, ActivityDelta, Capture, ExtraInputs, Inputs, activity_identities,
    commit_entity_id,
};

fn d(o: &str, n: &str, a: Option<u64>, r: Option<u64>, binary: bool) -> ActivityDelta {
    let p = |s: &str| (!s.is_empty()).then(|| s.into());
    ActivityDelta {
        old_path: p(o),
        new_path: p(n),
        added: a,
        deleted: r,
        binary,
    }
}

fn c(id: &str, ps: &[&str], date: &str, files: Vec<ActivityDelta>) -> ActivityCommit {
    ActivityCommit {
        id: id.into(),
        lineage_only: false,
        parents: ps.iter().map(|p| (*p).into()).collect(),
        author_date: date.into(),
        commit_date: date.into(),
        title: id.into(),
        files,
    }
}

fn snapshot(paths: &[&str]) -> EngineSnapshot {
    EngineSnapshot {
        label: "head".into(),
        revision: Some("head".into()),
        files: paths.iter().map(|&p| (p.into(), String::new())).collect(),
        links: Default::default(),
        directories: vec![],
        uncaptured: vec![],
        inventory: vec![],
        fingerprint: String::new(),
    }
}

fn activity_commits() -> Vec<ActivityCommit> {
    vec![
        c(
            "c1",
            &["base"],
            "2026-01-01T12:00:00+02:00",
            vec![
                d("old.rs", "old.rs", Some(4), Some(1), false),
                d("", "legacy.rs", Some(10), Some(0), false),
                d("", "reused.rs", Some(9), Some(0), false),
                d("img.png", "img.png", None, None, true),
            ],
        ),
        c(
            "c2",
            &["c1"],
            "2026-01-01T09:00:00-05:00",
            vec![
                d("reused.rs", "", Some(0), Some(9), false),
                d("legacy.rs", "new.rs", Some(2), Some(1), false),
            ],
        ),
        c(
            "c3",
            &["c2"],
            "2026-01-03T00:00:00Z",
            vec![
                d("", "reused.rs", Some(5), Some(0), false),
                d("new.rs", "new.rs", Some(3), Some(2), false),
            ],
        ),
    ]
}

fn assert_branch_rename_isolation(head: &EngineSnapshot) {
    let branch = vec![
        c("r", &["base"], "", vec![d("", "x.rs", None, None, false)]),
        c("b1", &["r"], "", vec![d("x.rs", "a.rs", None, None, false)]),
        c("b2", &["r"], "", vec![d("x.rs", "b.rs", None, None, false)]),
        c(
            "sib",
            &["base"],
            "",
            vec![d("x.rs", "x.rs", None, None, false)],
        ),
    ];
    let ids = activity_identities(head, &branch);
    assert_eq!(
        [0, 1, 2, 3].map(|i| ids[i][0].as_deref()),
        [None, Some("a.rs"), Some("b.rs"), None]
    );
}

#[test]
fn activity_follows_renames_isolates_reuse_branches_and_gaps() {
    let head = snapshot(&["old.rs", "new.rs", "reused.rs", "img.png", "a.rs", "b.rs"]);
    let mk_in = |extra| Inputs {
        history: None,
        measured: None,
        runtime: None,
        changed: None,
        extra,
    };
    assert!(
        (SOURCE.collect)(&Capture {
            head: &head,
            code: &[],
            inputs: mk_in(None)
        })
        .unwrap()
        .is_none()
    );
    let commits = activity_commits();
    let extra = ExtraInputs {
        activity: Some(&commits),
        max_commit_files: 50,
        tables: None,
        llvm_cov: None,
        jest: None,
        tag_dimensions: None,
    };
    let out = (SOURCE.collect)(&Capture {
        head: &head,
        code: &[],
        inputs: mk_in(Some(&extra)),
    })
    .unwrap()
    .unwrap();
    SOURCE
        .validate(&out, &head, &HashSet::new(), None, &mut HashSet::new())
        .unwrap();
    let row = |p: &str| {
        out.entities
            .iter()
            .find(|e| e.subkind.as_deref() == Some("git-file-activity") && e.location.file == p)
            .unwrap()
            .attrs
            .as_ref()
            .unwrap()
    };
    assert_eq!(
        (&row("old.rs")["commits"], &row("old.rs")["added"]),
        (&json!(1), &json!(4))
    );
    assert_eq!(
        (
            &row("new.rs")["commits"],
            &row("new.rs")["pathCommits"],
            &row("new.rs")["added"],
            &row("new.rs")["deleted"]
        ),
        (&json!(3), &json!(2), &json!(15), &json!(3))
    );
    assert_eq!(
        (
            &row("new.rs")["firstChange"],
            &row("new.rs")["evidence"][0]["id"]
        ),
        (&json!("2026-01-01T12:00:00+02:00"), &json!("c3"))
    );
    assert_eq!(
        (&row("reused.rs")["commits"], &row("reused.rs")["added"]),
        (&json!(1), &json!(5))
    );
    assert!(row("img.png").get("added").is_none() && out.limits.len() == 1);
    let c1 = out
        .entities
        .iter()
        .find(|e| e.id == commit_entity_id("c1"))
        .unwrap();
    assert!(
        c1.name.as_deref() == Some("c1") && c1.attrs.as_ref().unwrap().get("joinKey").is_none()
    );
    let q = crate::engine(&head, vec![out]).query_all(&json!([["repositoryFiles", "old.rs"], ["attach", {"kind": "git-file-activity", "as": "period"}]])).unwrap();
    assert!(q.items[0].attrs.as_ref().unwrap()["period.commits"] == 1 && q.limits.is_empty());
    assert_branch_rename_isolation(&head);
}

#[test]
fn direct_activity_follows_renames_through_lineage_only_merges() {
    let files = [("new.rs".into(), String::new())].into_iter().collect();
    let head = EngineSnapshot {
        label: "head".into(),
        revision: Some("head".into()),
        files,
        links: Default::default(),
        directories: vec![],
        uncaptured: vec![],
        inventory: vec![],
        fingerprint: String::new(),
    };
    let mut merge = c(
        "merge",
        &["before", "side"],
        "2026-01-02T00:00:00Z",
        vec![d("old.rs", "new.rs", Some(0), Some(0), false)],
    );
    merge.lineage_only = true;
    let commits = vec![
        c(
            "before",
            &["base"],
            "2026-01-01T00:00:00Z",
            vec![d("old.rs", "old.rs", Some(3), Some(1), false)],
        ),
        merge,
        c(
            "after",
            &["merge"],
            "2026-01-03T00:00:00Z",
            vec![d("new.rs", "new.rs", Some(2), Some(1), false)],
        ),
    ];
    let extra = ExtraInputs {
        activity: Some(&commits),
        max_commit_files: 50,
        tables: None,
        llvm_cov: None,
        jest: None,
        tag_dimensions: None,
    };
    let out = (SOURCE.collect)(&Capture {
        head: &head,
        code: &[],
        inputs: Inputs {
            history: None,
            measured: None,
            runtime: None,
            changed: None,
            extra: Some(&extra),
        },
    })
    .unwrap()
    .unwrap();
    let activity = out
        .entities
        .iter()
        .find(|row| row.subkind.as_deref() == Some("git-file-activity"))
        .unwrap();
    assert_eq!(activity.location.file, "new.rs");
    assert_eq!(activity.attrs.as_ref().unwrap()["commits"], json!(2));
    assert_eq!(activity.attrs.as_ref().unwrap()["pathCommits"], json!(1));
    assert_eq!(activity.attrs.as_ref().unwrap()["added"], json!(5));
    assert_eq!(activity.attrs.as_ref().unwrap()["deleted"], json!(2));
    assert_eq!(
        out.entities
            .iter()
            .filter(|row| row.subkind.as_deref() == Some("git-commit"))
            .map(|row| row.name.as_deref().unwrap())
            .collect::<Vec<_>>(),
        ["before", "after"]
    );
}

#[test]
fn both_history_steps_request_git_input() {
    for step in ["extensions", "attach"] {
        assert!(crate::query_uses_git_history(
            &json!({"steps":[[step,{"kind":"git-history-by-file"}]]})
        ));
    }
}

#[test]
fn providers_and_families_have_unique_names() {
    use std::collections::BTreeSet;
    let mut kinds = BTreeSet::new();
    let mut providers = BTreeSet::new();
    let mut roles = BTreeSet::new();
    for (source, _) in crate::SOURCES {
        let provider = source.families[0].provider;
        assert!(providers.insert(provider), "duplicate provider {provider}");
        for f in source.families {
            assert_eq!(f.provider, provider);
            assert!(kinds.insert(f.kind), "duplicate family {}", f.kind);
            for &role in f.link_roles {
                assert!(
                    !role.trim().is_empty(),
                    "blank link role on family {}",
                    f.kind
                );
                assert!(
                    roles.insert(role),
                    "duplicate link role {role} on family {}",
                    f.kind
                );
            }
        }
    }
}

#[test]
fn unknown_family_lists_choices_even_without_measurements() {
    let head = archlens_engine::to_engine_snapshot(&Default::default(), &Default::default());
    let engine = crate::engine(&head, vec![]);
    for query in [
        json!([["declarations"],["attach",{"kind":"typo","as":"test"}]]),
        json!([["extensions",{"kind":"typo"}]]),
    ] {
        let error = engine.query_all(&query).unwrap_err();
        assert_eq!(error.code, "invalid-step");
        for name in ["typo", "git-history-by-file", "istanbul-by-function"] {
            assert!(error.message.contains(name), "{error}");
        }
    }
}
