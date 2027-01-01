//! `archlens review` as a program. Expected lines are what `node dist/cli/review.js` prints for the
//! same arguments; the store count of the `Cache:` line is Rust's own.

use std::path::Path;
use std::process::Command;

/// Runs the review in `dir`; its exit code and what it printed to stderr.
fn review(dir: &Path, args: &[&str]) -> (Option<i32>, String) {
    let output = Command::new(env!("CARGO_BIN_EXE_archlens"))
        .arg("review")
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    let text = String::from_utf8_lossy(&output.stderr).into_owned();
    (output.status.code(), text)
}

fn git(repo: &Path, args: &[&str]) {
    let done = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(["-c", "user.name=t", "-c", "user.email=t@t"])
        .args(args)
        .status()
        .unwrap();
    assert!(done.success(), "{args:?}");
}

#[test]
fn a_refused_review_says_why_and_writes_nothing() {
    let dir = tempfile::tempdir().unwrap();
    for side in ["before", "after"] {
        std::fs::create_dir(dir.path().join(side)).unwrap();
        std::fs::write(dir.path().join(side).join("a.ts"), "export const a = 1;\n").unwrap();
    }
    let cases: [(&[&str], &str); 6] = [
        (&[], "Choose --repo or --base-dir/--head-dir.\n"),
        (
            &["--repo", "x", "--base-dir", "before"],
            "Choose --repo or --base-dir/--head-dir.\n",
        ),
        (
            &["--base-dir", "before", "--base", "HEAD"],
            "Git ref options require --repo.\n",
        ),
        (
            &["--repo", ".", "--merge-base"],
            "--merge-base requires --base.\n",
        ),
        (
            &["--head-dir", "after", "--no-html"],
            "Capture: start\nCapture: end\nBoth directory sides are required.\n",
        ),
        (
            &[
                "--base-dir",
                "before",
                "--head-dir",
                "after",
                "--history",
                "--no-html",
            ],
            "Capture: start\nCapture: end\nInventoried 1 → 1 paths (1 → 1 selected). Analyzing \
             inert source.\nHistory requires --repo and --base. Directory snapshots have no \
             verified chronology.\n",
        ),
    ];
    for (args, expected) in cases {
        let line = [args, &["--out", "out"]].concat();
        assert_eq!(
            review(dir.path(), &line),
            (Some(1), expected.to_string()),
            "{args:?}"
        );
        assert!(!dir.path().join("out").exists(), "{args:?}");
    }
}

#[test]
fn a_cache_is_read_back_by_the_next_run() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    for n in 1..=3 {
        std::fs::write(repo.join("a.ts"), format!("export const a = {n};\n")).unwrap();
        git(&repo, &["add", "a.ts"]);
        git(&repo, &["commit", "-qm", "c", "--", "a.ts"]);
    }
    let run = |out: &str, more: &[&str]| {
        let mut line = vec![
            "--repo",
            "repo",
            "--cache",
            "cache",
            "--no-html",
            "--out",
            out,
        ];
        line.extend(more);
        let (code, text) = review(dir.path(), &line);
        assert_eq!(code, Some(0), "{text}");
        text
    };

    let history = ["--base", "HEAD~2", "--structural-history"];
    for (out, counts) in [
        ("first", "\"hits\":0,\"misses\":3"),
        ("second", "\"hits\":3,\"misses\":0"),
    ] {
        let text = run(out, &history);
        // The analysis runs before the history and is reported after it, as today.
        let expected = format!(
            "History analysis cache: {{{counts},\"invalid\":0}}\nTS and execution analysis: \
             start\nTS and execution analysis: end\nExecution/views assembly: start\n"
        );
        assert!(text.contains(&expected), "{text}");
    }

    let first = run("third", &["--base", "HEAD~1"]);
    assert!(first.contains("Inventoried"), "{first}");
    assert!(first.contains("1 bundles"), "{first}");
    let again = run("fourth", &["--base", "HEAD~1"]);
    assert!(
        again.starts_with("Bundle cache read: start\nBundle cache read: end\nCache: "),
        "{again}"
    );
}

// Windows reads the backslash as a separator, so no such folder can be made there.
#[cfg(unix)]
#[test]
fn a_folder_name_with_a_backslash_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(repo.join(r"x\y")).unwrap();
    git(&repo, &["init", "-q"]);
    std::fs::write(repo.join(r"x\y/c.ts"), "export const c = 1;\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "c"]);
    let line = ["--repo", "repo", "--cache", "cache", "--out", "out"];
    let expected = "Bundle cache read: start\nBundle cache read: end\nCapture: start\nCapture: \
                    end\nUnsafe repository path: \"x\\\\y/c.ts\"\n";
    assert_eq!(review(dir.path(), &line), (Some(1), expected.to_string()));
    assert!(!dir.path().join("out").exists());
}

#[test]
fn external_inputs_are_refused_without_the_flag_even_with_a_filled_cache() {
    let dir = tempfile::tempdir().unwrap();
    let (repo, list, outside, cache) = (
        dir.path().join("repo"),
        dir.path().join("list"),
        dir.path().join("outside"),
        dir.path().join("cache"),
    );
    for p in [&repo, &list, &outside, &cache] {
        std::fs::create_dir(p).unwrap();
    }
    git(&repo, &["init", "-q"]);
    std::fs::write(repo.join("a.ts"), "export const a = 1;\n").unwrap();
    git(&repo, &["add", "a.ts"]);
    git(&repo, &["commit", "-qm", "c", "--", "a.ts"]);
    std::fs::write(outside.join("p.cpuprofile"), r#"{"nodes":[{"id":1,"callFrame":{"functionName":"(root)","scriptId":"0","url":"","lineNumber":-1,"columnNumber":-1}}],"startTime":0,"endTime":1,"samples":[1],"timeDeltas":[1]}"#).unwrap();
    std::fs::write(
        list.join("runtime.json"),
        r#"{"schemaVersion":1,"cpuProfilePath":"../outside/p.cpuprofile","bundles":[]}"#,
    )
    .unwrap();
    let run = |sub: &str, args: &[&str]| {
        let out = Command::new(env!("CARGO_BIN_EXE_archlens"))
            .arg(sub)
            .args(args)
            .env("ARCHLENS_CACHE_DIR", &cache)
            .current_dir(dir.path())
            .output()
            .unwrap();
        (
            out.status.code(),
            String::from_utf8_lossy(&out.stderr).into_owned(),
        )
    };
    let (code, err) = run(
        "review",
        &[
            "--repo",
            "repo",
            "--cache",
            "cache",
            "--no-html",
            "--inputs",
            "list/runtime.json",
            "--allow-external-inputs",
            "--out",
            "out1",
        ],
    );
    assert_eq!(code, Some(0), "{err}");
    assert!(cache.join("review-bundles").exists());
    let (code, err) = run(
        "review",
        &[
            "--repo",
            "repo",
            "--cache",
            "cache",
            "--no-html",
            "--inputs",
            "list/runtime.json",
            "--out",
            "out2",
        ],
    );
    assert_eq!(code, Some(1), "{err}");
    assert!(
        err.contains("--allow-external-inputs") && !dir.path().join("out2").exists(),
        "{err}"
    );
    let (code, err) = run(
        "report",
        &[
            "facts",
            "--repo",
            "repo",
            "--cache",
            "cache",
            "--inputs",
            "list/runtime.json",
            "--allow-external-inputs",
        ],
    );
    assert_eq!(code, Some(0), "{err}");
    assert!(cache.join("report-bundles").exists());
    let (code, err) = run(
        "report",
        &[
            "facts",
            "--repo",
            "repo",
            "--cache",
            "cache",
            "--inputs",
            "list/runtime.json",
        ],
    );
    assert_eq!(code, Some(1), "{err}");
    assert!(err.contains("--allow-external-inputs"), "{err}");
}
