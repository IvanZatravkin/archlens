use std::fs;
use std::io::Write;
use std::process::{Command, Output, Stdio};

use serde_json::{Value, json};
use tempfile::tempdir;

mod cycles;
mod plan;
mod tags;
mod values;

const BUILD: &str = env!("ARCHLENS_SOURCE_SHA256");

fn git(repo: &std::path::Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(repo)
        .args([
            "-c",
            "user.name=test",
            "-c",
            "user.email=test@example.invalid",
        ])
        .args(args)
        .output()
        .expect("git starts");
    assert!(
        output.status.success(),
        "git: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

fn fixture() -> (tempfile::TempDir, String) {
    let dir = tempdir().unwrap();
    git(dir.path(), &["init", "-q"]);
    fs::write(dir.path().join("tsconfig.json"), "{}\n").unwrap();
    fs::write(dir.path().join("index.ts"), "import { known } from './known';\nimport { absent } from './missing';\nimport 'external-pkg';\nexport const answer = known();\n").unwrap();
    fs::write(
        dir.path().join("known.ts"),
        "export function known(): number { return 42; }\n",
    )
    .unwrap();
    fs::write(dir.path().join("other.js"), "export const beta = 2;\n").unwrap();
    git(dir.path(), &["add", "."]);
    git(dir.path(), &["commit", "-qm", "fixture"]);
    let head = git(dir.path(), &["rev-parse", "HEAD"]);
    (dir, head)
}

fn call(repo: &std::path::Path, args: &[&str], input: Option<&str>) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_archlens"))
        .current_dir(repo)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    if let Some(input) = input {
        child
            .stdin
            .take()
            .unwrap()
            .write_all(input.as_bytes())
            .unwrap();
    }
    child.wait_with_output().unwrap()
}

fn batch(repo: &std::path::Path, head: &str, questions: Value) -> Value {
    let payload = json!({"version":"batch-1", "build":BUILD,
        "capture":{"repo":".","head":head}, "questions":questions});
    let output = call(repo, &["query", "--batch", "-"], Some(&payload.to_string()));
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

fn invoke_single(repo: &std::path::Path, base: Option<&str>, head: &str, recipe: &Value) -> Value {
    let query = recipe.to_string();
    let mut args = vec!["query", "--repo", "."];
    if let Some(base) = base {
        args.extend(["--base", base]);
    }
    args.extend(["--head", head, "--query", &query]);
    let output = call(repo, &args, None);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

fn assert_matches_single(repo: &std::path::Path, head: &str, row: &Value, recipe: &Value) {
    let expected = invoke_single(repo, None, head, recipe);
    assert_eq!(row["items"], expected["items"]);
    assert_eq!(row["limits"], expected["limits"]);
    assert_eq!(row["unmeasured"], expected["unmeasured"]);
    assert_eq!(
        row["counts"].as_array().unwrap().last().unwrap(),
        &json!(expected["items"].as_array().unwrap().len())
    );
}

#[test]
fn import_plan_collects_real_edges_and_gaps_then_semantic_neighbor_falls_back() {
    let (dir, head) = fixture();
    let imports = json!({"v":1,"steps":[["files","index.ts"],["imports"]]});
    let alone = batch(dir.path(), &head, json!([{"id":"imports","query":imports}]));
    assert_eq!(alone["plan"], "imports");
    let row = &alone["results"][0];
    assert_matches_single(dir.path(), &head, row, &imports);
    assert!(
        row["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["location"]["file"] == "known.ts"),
        "{}",
        row
    );
    assert!(
        !row["limits"].as_array().unwrap().is_empty(),
        "unresolved import must remain a reported gap: {row}"
    );

    let semantic = json!({"v":1,"steps":[["declarations",{"kind":"function"}]]});
    for (name, questions) in [
        (
            "semantic-first",
            json!([{"id":"semantic","query":semantic},{"id":"imports","query":imports}]),
        ),
        (
            "imports-first",
            json!([{"id":"imports","query":imports},{"id":"semantic","query":semantic}]),
        ),
    ] {
        let reply = batch(dir.path(), &head, questions);
        assert_eq!(reply["plan"], "full", "{name}");
        assert!(
            reply["planReason"]
                .as_str()
                .is_some_and(|reason| reason.contains("semantic")),
            "{reply}"
        );
        for (index, recipe) in (if name == "semantic-first" {
            [&semantic, &imports]
        } else {
            [&imports, &semantic]
        })
        .into_iter()
        .enumerate()
        {
            assert_matches_single(dir.path(), &head, &reply["results"][index], recipe);
        }
    }
}

#[test]
fn mixed_repeated_batch_keeps_repository_ids_and_intermediate_zero_counts() {
    let (dir, head) = fixture();
    let files = json!({"v":1,"steps":[["repositoryFiles"]]});
    let empty_after_open = json!({"v":1,"steps":[["files","**/*.ts"],["limit",0]]});
    let questions = json!([
        {"id":"zero","query":empty_after_open},
        {"id":"repo","query":files},
        {"id":"again","query":files}
    ]);
    let reply = batch(dir.path(), &head, questions);
    assert_eq!(reply["version"], "batch-1");
    assert_eq!(reply["build"], BUILD);
    assert_eq!(reply["snapshot"], head);
    assert_eq!(reply["exit"], 0);
    assert_eq!(reply["errors"], json!([]));
    let ids: Vec<_> = reply["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|answer| answer["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["zero", "repo", "again"]);
    assert_eq!(reply["results"][0]["counts"], json!([2, 0]));
    for (index, recipe) in [(0, &empty_after_open), (1, &files), (2, &files)] {
        assert_matches_single(dir.path(), &head, &reply["results"][index], recipe);
    }
    assert_eq!(reply["results"][1]["items"], reply["results"][2]["items"]);
    let names = reply["results"][1]["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|item| item["name"].as_str())
        .collect::<Vec<_>>();
    assert!(
        names.iter().any(|name| name.ends_with("index.ts")),
        "{names:?}"
    );
    assert!(
        names.iter().any(|name| name.ends_with("known.ts")),
        "{names:?}"
    );
    assert!(
        names.iter().any(|name| name.ends_with("other.js")),
        "{names:?}"
    );
}

#[test]
fn history_join_and_broad_extensions_keep_their_own_inputs() {
    let (dir, base) = fixture();
    let repo = dir.path();
    fs::write(
        repo.join("added.ts"),
        "export function added() { return 9; }\n",
    )
    .unwrap();
    git(repo, &["add", "."]);
    git(repo, &["commit", "-qm", "add function"]);
    let head = git(repo, &["rev-parse", "HEAD"]);
    let changed = json!([["extensions",{"kind":"changed-function"}],["join","declaration"]]);
    let broad = json!([["extensions"]]);
    let history = json!([["extensions",{"kind":"git-history-by-file"}],["join","head-file"]]);
    let missing = batch(repo, &head, json!([{"id":"missing","query":history}]));
    let row = &missing["results"][0];
    assert_matches_single(repo, &head, row, &history);
    assert!(
        row["limits"]
            .as_array()
            .unwrap()
            .iter()
            .any(|gap| gap["kind"] == "not-collected")
    );

    let questions = json!([{"id":"changed","query":changed},{"id":"broad","query":broad},{"id":"history","query":history}]);
    let payload = json!({"version":"batch-1","build":BUILD,"capture":{"repo":".","base":base,"head":head,"historyLimit":1},"questions":questions});
    let output = call(repo, &["query", "--batch", "-"], Some(&payload.to_string()));
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let reply: Value = serde_json::from_slice(&output.stdout).unwrap();
    for (index, recipe) in [&changed, &broad, &history].into_iter().enumerate() {
        let expected = invoke_single(repo, Some(&base), &head, recipe);
        let row = &reply["results"][index];
        assert_eq!(row["items"], expected["items"]);
        assert_eq!(row["limits"], expected["limits"]);
        assert_eq!(row["unmeasured"], expected["unmeasured"]);
    }
    assert_eq!(reply["results"][0]["items"][0]["name"], "added");
    assert_eq!(
        reply["results"][2]["items"][0]["id"],
        "repository:file:added.ts"
    );
}

#[test]
fn file_transport_and_nonvacuous_invalid_requests_use_cli_error_path() {
    let (dir, head) = fixture();
    let valid = json!({"version":"batch-1", "build":BUILD,
        "capture":{"repo":".","head":head},
        "questions":[{"id":"files","query":{"v":1,"steps":[["repositoryFiles"]]}}]});
    fs::write(dir.path().join("batch.json"), valid.to_string()).unwrap();
    let output = call(dir.path(), &["query", "--batch", "@batch.json"], None);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let reply: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(reply["results"][0]["id"], "files");
    assert_eq!(reply, batch(dir.path(), &head, valid["questions"].clone()));
    assert_eq!(reply["plan"], "inventory");
    for mixed in [vec!["--repo", "."], vec!["--batch", "-"]] {
        let mut args = vec!["query", "--batch", "@batch.json"];
        args.extend(mixed);
        let rejected = call(dir.path(), &args, None);
        assert_eq!(rejected.status.code(), Some(1));
        assert!(rejected.stdout.is_empty());
    }

    let question = json!([{"id":"ok","query":{"v":1,"steps":[["repositoryFiles"]]}}]);
    for bad in [
        json!({"version":"batch-1", "build":BUILD, "capture":{"repo":".","head":head}, "questions":question, "unexpected":true}),
        json!({"version":"batch-0", "build":BUILD, "capture":{"repo":".","head":head}, "questions":question}),
        json!({"version":"batch-1", "build":"different", "capture":{"repo":".","head":head}, "questions":question}),
        json!({"version":"batch-1", "build":BUILD, "capture":{"repo":".","head":head}, "questions":[{"id":"dup","query":{"v":1,"steps":[["repositoryFiles"]]}},{"id":"dup","query":{"v":1,"steps":[["repositoryFiles"]]}}]}),
    ] {
        let failed = call(
            dir.path(),
            &["query", "--batch", "-"],
            Some(&bad.to_string()),
        );
        assert_eq!(failed.status.code(), Some(1));
        assert!(failed.stdout.is_empty());
        assert!(!failed.stderr.is_empty());
    }
    let malformed_query = json!({"version":"batch-1", "build":BUILD, "capture":{"repo":".","head":head},
        "questions":[{"id":"bad","query":{"v":1,"steps":[["unknown"]]}}]});
    let failed = call(
        dir.path(),
        &["query", "--batch", "-"],
        Some(&malformed_query.to_string()),
    );
    assert_eq!(failed.status.code(), Some(1));
    assert!(failed.stdout.is_empty());
}

#[test]
fn reverse_and_transitive_walks_keep_external_targets_and_gaps() {
    let (dir, head) = fixture();
    let reverse = json!([["files", "known.ts"], ["importedBy"]]);
    let walk = json!([["files","index.ts"],["reachable",{"external":true}]]);
    let reply = batch(
        dir.path(),
        &head,
        json!([{"id":"reverse","query":reverse},{"id":"walk","query":walk}]),
    );
    assert_eq!(reply["plan"], "imports");
    let rows = &reply["results"];
    assert_matches_single(dir.path(), &head, &rows[0], &reverse);
    assert_matches_single(dir.path(), &head, &rows[1], &walk);
    assert_eq!(rows[0]["counts"], json!([1, 1]));
    assert_eq!(rows[0]["items"][0]["location"]["file"], "index.ts");
    assert!(
        rows[1]["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["name"] == "external-pkg")
    );
}

#[test]
fn an_input_manifest_preserves_the_single_queries_code_view() {
    use archlens_core::connectors::checks::sha256_hex;

    let (dir, head) = fixture();
    let repo = dir.path();
    let coverage = json!({"/build/known.ts":{"fnMap":{},"f":{},"s":{}}}).to_string();
    fs::write(repo.join("counts.json"), &coverage).unwrap();
    let manifest = json!({"schemaVersion":1,"revision":head,"inputs":[
        {"kind":"istanbul-coverage","path":"counts.json","sha256":sha256_hex(coverage.as_bytes())}
    ]});
    fs::write(repo.join("inputs.json"), manifest.to_string()).unwrap();
    let query = json!([["repositoryFiles"]]);
    let payload = json!({"version":"batch-1","build":BUILD,
        "capture":{"repo":".","head":head,"inputs":"inputs.json"},
        "questions":[{"id":"inventory","query":query}]});
    let output = call(repo, &["query", "--batch", "-"], Some(&payload.to_string()));
    let single = call(
        repo,
        &[
            "query",
            "--repo",
            ".",
            "--head",
            &head,
            "--inputs",
            "inputs.json",
            "--query",
            &query.to_string(),
        ],
        None,
    );
    assert!(output.status.success() && single.status.success());
    let expected: Value = serde_json::from_slice(&single.stdout).unwrap();
    let reply: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(reply["plan"], "full");
    assert!(
        reply["planReason"]
            .as_str()
            .is_some_and(|reason| reason.contains("Capture inputs")),
        "{reply}"
    );
    let row = &reply["results"][0];
    for key in ["items", "limits", "unmeasured"] {
        assert_eq!(row[key], expected[key]);
    }
}
