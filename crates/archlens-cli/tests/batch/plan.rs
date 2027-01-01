use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

use super::{assert_matches_single, batch, fs, git, json, tempdir};

fn add_symlink(repo: &Path, path: &str, target: &str) {
    let mut child = Command::new("git")
        .current_dir(repo)
        .args(["hash-object", "-w", "--stdin"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("git hash-object");
    child
        .stdin
        .take()
        .unwrap()
        .write_all(target.as_bytes())
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success());
    let oid = String::from_utf8(out.stdout).unwrap().trim().to_owned();
    git(
        repo,
        &[
            "update-index",
            "--add",
            "--cacheinfo",
            &format!("120000,{oid},{path}"),
        ],
    );
}

fn add_submodule(repo: &Path, path: &str, commit: &str) {
    git(
        repo,
        &[
            "update-index",
            "--add",
            "--cacheinfo",
            &format!("160000,{commit},{path}"),
        ],
    );
}

fn base_repo() -> (tempfile::TempDir, String) {
    let dir = tempdir().unwrap();
    let repo = dir.path();
    git(repo, &["init", "-q"]);
    fs::create_dir_all(repo.join("src/rules")).unwrap();
    fs::create_dir_all(repo.join("other")).unwrap();
    fs::write(repo.join("tsconfig.json"), "{}\n").unwrap();
    fs::write(
        repo.join("src/types.ts"),
        "export interface Check { id: string }\n",
    )
    .unwrap();
    fs::write(
        repo.join("src/rules/one.ts"),
        "import type { Check } from '../types';\nexport const one: Check = { id: 'one' };\n",
    )
    .unwrap();
    fs::write(
        repo.join("src/registry.ts"),
        "import { one } from './rules/one';\nexport const checks = [one];\n",
    )
    .unwrap();
    git(repo, &["add", "."]);
    git(repo, &["commit", "-qm", "base"]);
    let head = git(repo, &["rev-parse", "HEAD"]);
    (dir, head)
}

#[test]
fn unrelated_gaps_and_wide_globs_stay_narrow_and_keep_gaps_visible() {
    let (dir, commit_oid) = base_repo();
    let repo = dir.path();
    fs::write(
        repo.join("other/huge.ts"),
        format!("export const h = \"{}\";\n", "a".repeat(2_100_000)),
    )
    .unwrap();
    fs::write(
        repo.join("src/consumer.ts"),
        "import { h } from '../other/huge';\nexport const v = h;\n",
    )
    .unwrap();
    git(repo, &["add", "other/huge.ts", "src/consumer.ts"]);
    add_symlink(repo, "linked/skills", "../.agents/skills");
    add_submodule(repo, "vendor/sub", &commit_oid);
    git(repo, &["commit", "-qm", "unrelated gaps"]);
    let head = git(repo, &["rev-parse", "HEAD"]);

    let links = json!([["files", ["**/*.ts", "**/*.tsx"]], ["links"]]);
    let cycles = json!([
        ["files", ["**/*.ts", "**/*.tsx"]],
        ["cycles", {"details": true, "self": true}]
    ]);
    let values = json!([
        ["files", "src/rules/**/*.ts"],
        ["valueExports", {"file": "src/types.ts", "name": "Check"}]
    ]);
    let repo_files = json!([["repositoryFiles"]]);
    let reply = batch(
        repo,
        &head,
        json!([
            {"id": "links", "query": links},
            {"id": "cycles", "query": cycles},
            {"id": "values", "query": values},
            {"id": "inventory", "query": repo_files}
        ]),
    );
    assert_eq!(reply["plan"], "values", "{reply}");
    assert!(reply.get("planReason").is_none(), "{reply}");
    for (i, recipe) in [(0, &links), (1, &cycles), (2, &values), (3, &repo_files)] {
        assert_matches_single(repo, &head, &reply["results"][i], recipe);
    }
    assert!(
        reply["results"][0]["limits"]
            .as_array()
            .unwrap()
            .iter()
            .any(|g| { g["kind"] == "uncaptured" && g["targetFile"] == "other/huge.ts" })
    );
    assert!(
        reply["results"][3]["limits"]
            .as_array()
            .unwrap()
            .iter()
            .any(|g| { g["kind"] == "uncaptured" && g["location"]["file"] == "linked/skills" })
    );

    let reverse = json!([["files", "src/rules/one.ts"], ["importedBy"]]);
    let rev_reply = batch(repo, &head, json!([{"id": "rev", "query": reverse}]));
    assert_eq!(rev_reply["plan"], "imports", "{rev_reply}");
    assert!(rev_reply.get("planReason").is_none(), "{rev_reply}");
    for path in ["other/huge.ts", "vendor/sub"] {
        assert!(
            rev_reply["results"][0]["limits"]
                .as_array()
                .unwrap()
                .iter()
                .any(|g| g["kind"] == "uncaptured" && g["location"]["file"] == path),
            "{path}: {rev_reply}"
        );
    }
    assert_matches_single(repo, &head, &rev_reply["results"][0], &reverse);
}

#[test]
fn relevant_gaps_and_unreadable_config_stay_narrow_and_never_report_clean() {
    let links = json!([["files", "src/rules/**/*.ts"], ["links"]]);
    let reverse = json!([["files", "src/rules/one.ts"], ["importedBy"]]);
    let check_case = |mutate: &dyn Fn(&Path, &str), expected_path: &str, limit_kind: &str| {
        let (dir, commit_oid) = base_repo();
        mutate(dir.path(), &commit_oid);
        git(dir.path(), &["commit", "-qm", expected_path]);
        let head = git(dir.path(), &["rev-parse", "HEAD"]);
        let reply = batch(
            dir.path(),
            &head,
            json!([
                {"id": "links", "query": links},
                {"id": "rev", "query": reverse}
            ]),
        );
        assert_eq!(reply["plan"], "imports", "{expected_path}: {reply}");
        assert!(reply.get("planReason").is_none(), "{reply}");
        for (i, recipe) in [(0, &links), (1, &reverse)] {
            assert!(
                reply["results"][i]["limits"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|g| {
                        g["kind"] == limit_kind
                            && (g["location"]["file"] == expected_path
                                || g["detail"]
                                    .as_str()
                                    .is_some_and(|d| d.contains(expected_path)))
                    }),
                "{expected_path} ({i}): {reply}"
            );
            assert_matches_single(dir.path(), &head, &reply["results"][i], recipe);
        }
    };

    check_case(
        &|r, _| add_symlink(r, "src/rules/linked.ts", "../types.ts"),
        "src/rules/linked.ts",
        "uncaptured",
    );
    check_case(
        &|r, _| {
            fs::write(
                r.join("src/rules/huge.ts"),
                format!("export const b = \"{}\";\n", "x".repeat(2_100_000)),
            )
            .unwrap();
            git(r, &["add", "src/rules/huge.ts"]);
        },
        "src/rules/huge.ts",
        "uncaptured",
    );
    check_case(
        &|r, oid| add_submodule(r, "src/rules/sub", oid),
        "src/rules/sub",
        "uncaptured",
    );
    check_case(
        &|r, _| {
            git(r, &["rm", "-q", "tsconfig.json"]);
            add_symlink(r, "tsconfig.json", "other/tsconfig.json");
        },
        "tsconfig.json",
        "not-collected",
    );
    check_case(
        &|r, _| {
            fs::write(r.join("package.json"), "{invalid\n").unwrap();
            git(r, &["add", "package.json"]);
        },
        "package.json",
        "parse-error",
    );

    let (dir, _) = base_repo();
    fs::write(
        dir.path().join("src/types.d.ts"),
        format!(
            "export interface Check {{ id: string; /* {} */ }}\n",
            "x".repeat(2_100_000)
        ),
    )
    .unwrap();
    git(dir.path(), &["add", "src/types.d.ts"]);
    git(dir.path(), &["commit", "-qm", "oversized declaration file"]);
    let head = git(dir.path(), &["rev-parse", "HEAD"]);
    let values = json!([
        ["files", "src/rules/**/*.ts"],
        ["valueExports", {"file": "src/types.d.ts", "name": "Check"}]
    ]);
    let reply = batch(
        dir.path(),
        &head,
        json!([{"id": "values", "query": values}]),
    );
    assert_eq!(reply["plan"], "values", "{reply}");
    assert!(reply.get("planReason").is_none(), "{reply}");
    assert!(
        reply["results"][0]["limits"]
            .as_array()
            .unwrap()
            .iter()
            .any(|g| {
                g["kind"] == "value-export"
                    && g["detail"]
                        .as_str()
                        .is_some_and(|d| d.contains("src/types.d.ts"))
            }),
        "{reply}"
    );
    assert_matches_single(dir.path(), &head, &reply["results"][0], &values);
}
