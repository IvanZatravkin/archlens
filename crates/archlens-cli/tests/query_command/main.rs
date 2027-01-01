use std::fs;
use std::process::Command;

use archlens_core::connectors::checks::sha256_hex;
use serde_json::{Value, json};

fn git(root: &std::path::Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(root)
        .args(["-c", "user.name=t", "-c", "user.email=t@t"])
        .args(args)
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    String::from_utf8(output.stdout).unwrap().trim().to_string()
}

fn cli(root: &std::path::Path, args: &[&str], capture: &[&str]) -> String {
    let result = Command::new(env!("CARGO_BIN_EXE_archlens"))
        .current_dir(root)
        .args(args)
        .args(capture)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{args:?} {capture:?}: {}\n{}",
        String::from_utf8_lossy(&result.stderr),
        String::from_utf8_lossy(&result.stdout)
    );
    String::from_utf8(result.stdout).unwrap()
}

const CHANGES: &str = r#"[["extensions",{"kind":"changed-function"}]]"#;

fn changed_report(root: &std::path::Path, capture: &[&str], out: &str) -> (String, String) {
    let facts = cli(
        root,
        &["report", "facts", "--no-cache", "--query", CHANGES],
        capture,
    );
    let header = if facts.starts_with("revision:") { 2 } else { 3 };
    let binding = facts.lines().take(header).collect::<Vec<_>>().join("\n");
    let report = format!(
        "format: archlens-report/1\n{binding}\ntitle: Changes\nbarPicture:\n  query: {CHANGES}\n  value: addedLines\n  unit: LOC\n"
    );
    fs::write(root.join("changes.yaml"), report).unwrap();
    cli(
        root,
        &[
            "report",
            "render",
            "--no-cache",
            "--report",
            "changes.yaml",
            "--out",
            out,
        ],
        capture,
    );
    let rows = facts
        .split_once("Query rows:\nfile\tname\tattributes")
        .and_then(|(_, rest)| {
            rest.strip_prefix('\n')
                .or_else(|| rest.is_empty().then_some(rest))
        })
        .unwrap();
    (
        rows.to_owned(),
        fs::read_to_string(root.join(out).join("report.txt")).unwrap(),
    )
}

#[test]
fn subfolder_query_facts_and_bars_ignore_a_pure_rename() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let repo = root.join("repo");
    let sub = repo.join("sub");
    fs::create_dir_all(&sub).unwrap();
    git(&repo, &["init", "-q"]);
    fs::write(sub.join("tsconfig.json"), "{}").unwrap();
    fs::write(sub.join("a.ts"), "export function edited() { return 1; }\n").unwrap();
    fs::write(sub.join("b.ts"), "export function moved() { return 3; }\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "before"]);
    git(&repo, &["mv", "sub/b.ts", "sub/c.ts"]);
    fs::write(sub.join("a.ts"), "export function edited() { return 2; }\n").unwrap();
    git(&repo, &["commit", "-qam", "after"]);
    let capture = ["--repo", "repo/sub", "--base", "HEAD^", "--head", "HEAD"];
    for relative in ["false", "true"] {
        git(&repo, &["config", "diff.relative", relative]);
        let result: Value =
            serde_json::from_str(&cli(root, &["query", "--query", CHANGES], &capture)).unwrap();
        let items = result["items"].as_array().unwrap();
        assert_eq!(items.len(), 1, "{result}");
        assert_eq!(items[0]["name"], "edited");
        assert_eq!(items[0]["location"]["file"], "a.ts");
        assert_eq!(items[0]["attrs"]["addedLines"], 1);
        let (rows, bars) = changed_report(root, &capture, relative);
        assert!(
            rows.starts_with(&format!("a.ts\tedited\t{}", items[0]["attrs"])),
            "{rows}"
        );
        assert!(!rows.contains("c.ts\t"), "{rows}");
        assert!(bars.contains("Bars:\nedited (a.ts:1)\t1 LOC"), "{bars}");
        assert!(!bars.contains("c.ts"), "{bars}");
    }
}

#[test]
fn head_only_query_gap_survives_saving_a_review() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let repo = root.join("repo");
    fs::create_dir(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    fs::write(repo.join("tsconfig.json"), "{}").unwrap();
    fs::write(repo.join("a.ts"), "export function a() {}\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "snapshot"]);
    let live = ["--repo", "repo", "--head", "HEAD"];
    let result: Value =
        serde_json::from_str(&cli(root, &["query", "--query", CHANGES], &live)).unwrap();
    let gap = result["limits"]
        .as_array()
        .unwrap()
        .iter()
        .find(|limit| limit["provider"] == "changed-functions" && limit["kind"] == "not-collected")
        .unwrap();
    let detail = gap["detail"].as_str().unwrap();
    let same_revision = ["--repo", "repo", "--base", "HEAD", "--head", "HEAD"];
    let same_result: Value =
        serde_json::from_str(&cli(root, &["query", "--query", CHANGES], &same_revision)).unwrap();
    let same_gap = same_result["limits"]
        .as_array()
        .unwrap()
        .iter()
        .find(|limit| limit["provider"] == "changed-functions" && limit["kind"] == "not-collected")
        .unwrap();
    assert_eq!(same_gap["detail"].as_str().unwrap(), detail);
    cli(root, &["review", "--no-html", "--out", "saved"], &live);
    for (capture, out) in [
        (&live[..], "live"),
        (&same_revision[..], "same-revision"),
        (&["--review", "saved"][..], "reload"),
    ] {
        let (rows, bars) = changed_report(root, capture, out);
        assert!(
            rows.contains(&format!("gap\tchanged-functions\t{detail}")),
            "{rows}"
        );
        assert!(
            bars.contains(&format!("changed-functions: {detail}")),
            "{bars}"
        );
    }
}

#[test]
fn saved_directory_pair_has_a_comparison_without_revision_ids() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for (side, n) in [("before", 1), ("after", 2)] {
        let folder = root.join(side);
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("tsconfig.json"), "{}").unwrap();
        fs::write(
            folder.join("a.ts"),
            format!("export function a() {{ return {n}; }}\n"),
        )
        .unwrap();
    }
    cli(
        root,
        &["review", "--no-html", "--out", "saved"],
        &["--base-dir", "before", "--head-dir", "after"],
    );
    let (rows, bars) = changed_report(root, &["--review", "saved"], "out");
    assert!(rows.starts_with("a.ts\ta\t"), "{rows}");
    assert!(bars.contains("Bars:\na (a.ts:1)\t1 LOC"), "{bars}");

    cli(
        root,
        &["review", "--no-html", "--out", "same"],
        &["--base-dir", "before", "--head-dir", "before"],
    );
    let (rows, bars) = changed_report(root, &["--review", "same"], "same-out");
    assert!(rows.trim().is_empty(), "{rows}");
    assert!(!bars.contains("changed-functions:"), "{bars}");
}

#[test]
fn coverage_joins_checked_function_counters_and_keeps_missing_ids() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    git(root, &["init", "-q"]);
    fs::write(root.join("tsconfig.json"), "{}").unwrap();
    fs::write(
        root.join("a.ts"),
        "function a() {} const x = function b() {}; function c() {}\n",
    )
    .unwrap();
    fs::write(root.join("b.ts"), "function d() {}\n").unwrap();
    git(root, &["add", "."]);
    git(root, &["commit", "-qm", "fixture"]);
    let revision = git(root, &["rev-parse", "HEAD"]);
    let function = |column: u32| {
        json!({"loc": {
            "start": {"line": 1, "column": column},
            "end": {"line": 1, "column": column + 2}
        }})
    };
    let coverage = json!({"/build/a.ts": {
        "fnMap": {"9": function(13), "1": function(39), "3": function(56), "4": function(4)},
        "f": {"1": 7, "9": 0, "4": 1}, "s": {"3": 11}
    }, "/build/b.ts": {
        "inputSourceMap": {"version": 3},
        "fnMap": {"0": function(13)}, "f": {"0": 8}
    }})
    .to_string();
    fs::write(root.join("counts.json"), &coverage).unwrap();
    let manifest = json!({"schemaVersion": 1, "revision": revision, "inputs": [
        {"kind": "istanbul-coverage", "path": "counts.json", "sha256": sha256_hex(coverage.as_bytes())}
    ]});
    fs::write(root.join("inputs.json"), manifest.to_string()).unwrap();
    let run = |extra: &[&str]| {
        let query = json!([["declarations", {"kind": "function"}],
            ["attach", {"kind": "istanbul-by-function", "as": "test"}]]);
        let output = Command::new(env!("CARGO_BIN_EXE_archlens"))
            .current_dir(root)
            .args(["query", "--repo", ".", "--head", "HEAD", "--query"])
            .arg(query.to_string())
            .args(extra)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    };
    let result = run(&["--inputs", "inputs.json"]);
    let items = result["items"].as_array().unwrap();
    assert_eq!(items.len(), 4, "{result}");
    assert_eq!(items[0]["name"], "a");
    assert_eq!(items[0]["attrs"]["test.hits"], 0, "{result}");
    assert_eq!(items[1]["name"], "b");
    assert_eq!(items[1]["attrs"]["test.hits"], 7);
    assert!(items[2]["attrs"].get("test.hits").is_none());
    assert!(items[3]["attrs"].get("test.hits").is_none());
    assert_eq!(
        result["unmeasured"][0]["ids"],
        json!([items[2]["id"], items[3]["id"]])
    );
    let limits = result["limits"].to_string();
    assert!(limits.contains("generated code"), "{limits}");
    assert!(!limits.contains("Incomplete Istanbul"), "{limits}");
    let absent = run(&[]);
    assert_eq!(absent["unmeasured"][0]["ids"].as_array().unwrap().len(), 4);
    assert_eq!(absent["limits"][0]["provider"], "istanbul-coverage");
}

mod changed;
