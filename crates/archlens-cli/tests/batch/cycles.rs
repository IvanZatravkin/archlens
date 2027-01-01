use std::fs;
use std::process::Output;

use serde_json::{Value, json};
use tempfile::tempdir;

use super::{BUILD, call, git};

mod links;
mod loads;
mod resolution;

const PROJECT: &str = "project.settings.json";

fn fixture() -> (tempfile::TempDir, String) {
    let dir = tempdir().unwrap();
    git(dir.path(), &["init", "-q"]);
    fs::create_dir_all(dir.path().join("src")).unwrap();
    fs::write(dir.path().join("tsconfig.json"), "{}\n").unwrap();
    fs::write(
        dir.path().join(PROJECT),
        r#"{"compilerOptions":{"baseUrl":".","paths":{"@cycle/*":["src/*"]}},"include":["src/**/*.ts"]}"#,
    )
    .unwrap();
    fs::write(
        dir.path().join("src/a.ts"),
        "import { b, type B } from \"@cycle/b\";\nexport { b as forwarded } from \"@cycle/b\";\nimport type { T } from \"@cycle/types\";\nexport type A = number;\nexport const a: B | T = b;\n",
    )
    .unwrap();
    fs::write(
        dir.path().join("src/b.ts"),
        "import { a } from \"@cycle/a\";\nexport { a as forwarded } from \"@cycle/a\";\nexport const b = a;\nexport type B = number;\n",
    )
    .unwrap();
    fs::write(
        dir.path().join("src/types.ts"),
        "import type { A } from \"@cycle/a\";\nexport type T = A;\n",
    )
    .unwrap();
    git(dir.path(), &["add", "."]);
    git(dir.path(), &["commit", "-qm", "cycle fixture"]);
    let head = git(dir.path(), &["rev-parse", "HEAD"]);
    (dir, head)
}

fn cycle_query() -> Value {
    json!({"v":1,"steps":[["files","src/**/*.ts"],["cycles"]]})
}

fn run_batch(repo: &std::path::Path, head: &str, project: &str, questions: Value) -> Output {
    let payload = json!({"version":"batch-1","build":BUILD,
        "capture":{"repo":".","head":head,"project":project},"questions":questions});
    call(repo, &["query", "--batch", "-"], Some(&payload.to_string()))
}

fn projection(result: &Value) -> String {
    let mut lines = vec!["file\tname\tattributes".to_string()];
    lines.extend(result["items"].as_array().unwrap().iter().map(|item| {
        format!(
            "{}\t{}\t{}",
            item["location"]["file"].as_str().unwrap(),
            item["name"].as_str().unwrap_or_default(),
            if item["attrs"].is_null() {
                "{}".to_string()
            } else {
                item["attrs"].to_string()
            }
        )
    }));
    lines.extend(result["limits"].as_array().unwrap().iter().map(|gap| {
        format!(
            "gap\t{}\t{}",
            gap["provider"].as_str().unwrap(),
            gap["detail"].as_str().unwrap()
        )
    }));
    lines.extend(
        result["unmeasured"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|gap| {
                gap["ids"].as_array().unwrap().iter().map(move |id| {
                    format!(
                        "not measured\t{}\t{}\t{}",
                        gap["provider"].as_str().unwrap(),
                        gap["name"].as_str().unwrap(),
                        id.as_str().unwrap()
                    )
                })
            }),
    );
    lines.join("\n")
}

fn assert_cycle_sites(result: &Value) {
    let items = result["items"].as_array().unwrap();
    assert_eq!(items.len(), 1, "{result}");
    let attrs = &items[0]["attrs"];
    assert_eq!(attrs["members"], json!(["src/a.ts", "src/b.ts"]));
    assert_eq!(attrs["path"], json!(["src/a.ts", "src/b.ts", "src/a.ts"]));
    let hops = attrs["hops"].as_array().unwrap();
    assert_eq!(hops.len(), 2);
    for (hop, from, to, source, target) in [
        (&hops[0], "src/a.ts", "src/b.ts", "src/a.ts", "src/b.ts"),
        (&hops[1], "src/b.ts", "src/a.ts", "src/b.ts", "src/a.ts"),
    ] {
        assert_eq!(hop["from"], from);
        assert_eq!(hop["to"], to);
        let sites = hop["sites"].as_array().unwrap();
        assert_eq!(sites.len(), 2);
        assert!(
            sites
                .iter()
                .all(|site| { site["source"] == source && site["target"] == target })
        );
        assert_eq!(
            sites
                .iter()
                .map(|site| site["location"]["line"].as_u64().unwrap())
                .collect::<Vec<_>>(),
            [1, 2]
        );
    }
}

#[test]
fn project_cycles_match_report_across_narrow_and_full_batches() {
    let (dir, head) = fixture();
    let repo = dir.path();
    let query = cycle_query();
    let narrow_output = run_batch(repo, &head, PROJECT, json!([{"id":"cycle","query":query}]));
    assert!(
        narrow_output.status.success(),
        "{}",
        String::from_utf8_lossy(&narrow_output.stderr)
    );
    let narrow: Value = serde_json::from_slice(&narrow_output.stdout).unwrap();
    assert_eq!(narrow["plan"], "imports");
    let narrow_result = &narrow["results"][0];
    assert_cycle_sites(narrow_result);

    let declarations = json!({"v":1,"steps":[["declarations",{"kind":"function"}]]});
    let full_output = run_batch(
        repo,
        &head,
        PROJECT,
        json!([
            {"id":"cycle","query":query},
            {"id":"declarations","query":declarations}
        ]),
    );
    assert!(
        full_output.status.success(),
        "{}",
        String::from_utf8_lossy(&full_output.stderr)
    );
    let full: Value = serde_json::from_slice(&full_output.stdout).unwrap();
    assert_eq!(full["plan"], "full");
    assert_eq!(full["results"][0]["items"], narrow_result["items"]);
    assert_eq!(full["results"][0]["limits"], narrow_result["limits"]);
    assert_eq!(
        full["results"][0]["unmeasured"],
        narrow_result["unmeasured"]
    );
    assert_cycle_sites(&full["results"][0]);

    let query_text = query.to_string();
    let report = call(
        repo,
        &[
            "report",
            "facts",
            "--repo",
            ".",
            "--head",
            &head,
            "--project",
            PROJECT,
            "--query",
            &query_text,
            "--no-cache",
        ],
        None,
    );
    assert!(
        report.status.success(),
        "{}",
        String::from_utf8_lossy(&report.stderr)
    );
    let facts = String::from_utf8(report.stdout).unwrap();
    assert_eq!(
        facts.split_once("Query rows:\n").unwrap().1,
        projection(narrow_result)
    );

    let unsafe_batch = run_batch(
        repo,
        &head,
        "../project.settings.json",
        json!([{"id":"cycle","query":query}]),
    );
    assert_eq!(unsafe_batch.status.code(), Some(1));
    assert!(unsafe_batch.stdout.is_empty());
    let unsafe_report = call(
        repo,
        &[
            "report",
            "facts",
            "--repo",
            ".",
            "--head",
            &head,
            "--project",
            "../project.settings.json",
            "--query",
            &query_text,
            "--no-cache",
        ],
        None,
    );
    assert_eq!(unsafe_report.status.code(), Some(1));
    assert!(unsafe_report.stdout.is_empty());
}
