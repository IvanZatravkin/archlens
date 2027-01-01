//! Batch CLI integration tests for code-tag extraction and `capture.tagDimensions`.

use std::path::Path;

use super::{BUILD, Value, call, fs, git, json, tempdir};

fn batch_capture(repo: &Path, capture: Value, questions: Value) -> Value {
    let payload = json!({
        "version": "batch-1",
        "build": BUILD,
        "capture": capture,
        "questions": questions,
    });
    let output = call(repo, &["query", "--batch", "-"], Some(&payload.to_string()));
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

fn repo_fixture() -> (tempfile::TempDir, String, String, String) {
    let dir = tempdir().unwrap();
    let repo = dir.path();
    git(repo, &["init", "-q"]);
    fs::create_dir_all(repo.join("src")).unwrap();
    fs::write(repo.join("tsconfig.json"), "{}\n").unwrap();
    fs::write(
        repo.join("src/helper.ts"),
        "export function helper(v: number): number { return v; }\n",
    )
    .unwrap();
    fs::write(
        repo.join("src/math.ts"),
        "// @feature demo\nimport { helper } from './helper';\n\n// @topic [alpha]\n// @mechanism clamp\nexport function clampValue(v: number): number {\n  return helper(v);\n}\n",
    )
    .unwrap();
    fs::write(
        repo.join("src/lib.rs"),
        "//! @feature demo\n\n/// @topic [math]\n#[inline]\npub fn rust_calc(x: i32) -> i32 {\n    x + 1\n}\n",
    )
    .unwrap();
    fs::write(
        repo.join("src/shader.wgsl"),
        "// @topic [gpu]\n@fragment\nfn fs_main() {}\n",
    )
    .unwrap();
    git(repo, &["add", "."]);
    git(repo, &["commit", "-qm", "base"]);
    let base = git(repo, &["rev-parse", "HEAD"]);

    // Move declaration down across commits while updating its tag.
    fs::write(
        repo.join("src/math.ts"),
        "// @feature demo\nimport { helper } from './helper';\n\nexport function spacer(): number { return 0; }\n\n// @topic [beta]\n// @mechanism clamp\nexport function clampValue(v: number): number {\n  return helper(v);\n}\n",
    )
    .unwrap();
    git(repo, &["add", "src/math.ts"]);
    git(repo, &["commit", "-qm", "move decl and change tag"]);
    let moved = git(repo, &["rev-parse", "HEAD"]);

    // Change only the tag without moving the declaration.
    fs::write(
        repo.join("src/math.ts"),
        "// @feature demo\nimport { helper } from './helper';\n\nexport function spacer(): number { return 0; }\n\n// @topic [gamma]\n// @mechanism clamp\nexport function clampValue(v: number): number {\n  return helper(v);\n}\n",
    )
    .unwrap();
    git(repo, &["add", "src/math.ts"]);
    git(repo, &["commit", "-qm", "tag only change"]);
    let head = git(repo, &["rev-parse", "HEAD"]);
    (dir, base, moved, head)
}

fn by_topic(value: &str) -> Value {
    json!([
        ["extensions", {"kind": "code-tag"}],
        ["where", {"attrs": {"dimension": "topic", "value": value}}]
    ])
}

fn assert_tag_moves_across_commits(repo: &Path, base: &str, moved: &str) -> u64 {
    let base_reply = batch_capture(
        repo,
        json!({"repo": ".", "head": base}),
        json!([{"id": "alpha", "query": by_topic("alpha")}]),
    );
    let base_alpha = base_reply["results"][0]["items"].as_array().unwrap();
    assert_eq!(base_alpha.len(), 1, "{base_reply}");
    assert_eq!(base_alpha[0]["attrs"]["symbol"], "clampValue");
    let base_line = base_alpha[0]["location"]["line"].as_u64().unwrap();

    let moved_reply = batch_capture(
        repo,
        json!({"repo": ".", "head": moved}),
        json!([
            {"id": "alpha", "query": by_topic("alpha")},
            {"id": "beta", "query": by_topic("beta")}
        ]),
    );
    assert!(
        moved_reply["results"][0]["items"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let moved_beta = moved_reply["results"][1]["items"].as_array().unwrap();
    assert_eq!(moved_beta.len(), 1, "{moved_reply}");
    let moved_line = moved_beta[0]["location"]["line"].as_u64().unwrap();
    assert!(moved_line > base_line, "expected moved line > {base_line}");
    moved_line
}

fn head_tags_reply(repo: &Path, base: &str, head: &str) -> Value {
    batch_capture(
        repo,
        json!({
            "repo": ".",
            "base": base,
            "head": head,
            "historyLimit": 5,
            "tagDimensions": ["mechanism"],
            "tables": [{
                "name": "owners",
                "key": "file",
                "revision": head,
                "date": "2026-12-30",
                "origin": "test",
                "rows": [{"key": "src/math.ts", "values": {"owner": "core"}}]
            }]
        }),
        json!([
            {
                "id": "feature",
                "query": [
                    ["extensions", {"kind": "code-tag"}],
                    ["where", {"attrs": {"dimension": "feature", "value": "demo"}}]
                ]
            },
            {"id": "beta", "query": by_topic("beta")},
            {"id": "gamma", "query": by_topic("gamma")},
            {
                "id": "mechanism",
                "query": [
                    ["extensions", {"kind": "code-tag"}],
                    ["where", {"attrs": {"dimension": "mechanism", "value": "clamp"}}]
                ]
            },
            {"id": "gpu", "query": by_topic("gpu")},
            {
                "id": "joined",
                "query": [
                    ["files", "src/math.ts"],
                    ["attach", {"kind": "code-tags-by-file", "as": "tags"}],
                    ["attach", {"kind": "git-file-activity", "as": "activity"}],
                    ["attach", {"kind": "table-by-file", "table": "owners", "as": "meta"}]
                ]
            }
        ]),
    )
}

fn assert_head_tags_and_joins(head_reply: &Value, moved_line: u64) {
    let results = head_reply["results"].as_array().unwrap();
    let feature_files: Vec<_> = results[0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["location"]["file"].as_str().unwrap())
        .collect();
    assert!(feature_files.contains(&"src/math.ts"), "{feature_files:?}");
    assert!(feature_files.contains(&"src/lib.rs"), "{feature_files:?}");
    assert!(results[1]["items"].as_array().unwrap().is_empty());
    let gamma = results[2]["items"].as_array().unwrap();
    assert_eq!(gamma.len(), 1);
    assert_eq!(gamma[0]["location"]["line"].as_u64(), Some(moved_line));
    assert_eq!(results[3]["items"].as_array().unwrap().len(), 1);
    assert_eq!(results[3]["items"][0]["attrs"]["symbol"], "clampValue");
    assert_eq!(results[4]["items"].as_array().unwrap().len(), 1);
    assert_eq!(
        results[4]["items"][0]["location"]["file"],
        "src/shader.wgsl"
    );
    // The real WGSL provider places the entry point, so the tag above `@fragment` joins it.
    assert_eq!(results[4]["items"][0]["attrs"]["targetKind"], "declaration");
    assert_eq!(results[4]["items"][0]["attrs"]["symbol"], "fs_main");

    let joined = results[5]["items"][0]["attrs"].as_object().unwrap();
    assert_eq!(joined["tags.features"], json!(["demo"]));
    assert_eq!(joined["tags.topics"], json!(["gamma"]));
    assert_eq!(joined["tags.mechanism"], json!(["clamp"]));
    assert_eq!(joined["tags.language"], json!("typescript"));
    assert_eq!(joined["meta.owner"], json!("core"));
    assert!(joined["activity.added"].as_u64().is_some_and(|n| n > 0));
}

#[test]
fn batch_tags_filter_join_custom_dimension_and_track_tag_changes() {
    let (dir, base, moved, head) = repo_fixture();
    let repo = dir.path();

    let moved_line = assert_tag_moves_across_commits(repo, &base, &moved);
    let head_reply = head_tags_reply(repo, &base, &head);
    assert_head_tags_and_joins(&head_reply, moved_line);

    let reserved_payload = json!({
        "version": "batch-1",
        "build": BUILD,
        "capture": {"repo": ".", "head": head, "tagDimensions": ["topics"]},
        "questions": [{"id": "q", "query": by_topic("gamma")}],
    });
    let rejected = call(
        repo,
        &["query", "--batch", "-"],
        Some(&reserved_payload.to_string()),
    );
    assert!(!rejected.status.success());
    let stderr = String::from_utf8_lossy(&rejected.stderr);
    assert!(stderr.contains("Reserved tagDimensions"), "{stderr}");
}
