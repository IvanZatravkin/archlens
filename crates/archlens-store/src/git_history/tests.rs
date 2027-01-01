//! `git_history_case.json` holds the commits of a repository and what
//! `dist/connectors/git-history.js` and `dist/core/analyze.js` gave for it. Authors and dates
//! are fixed, so the commit ids here are the ones recorded.
use std::fs;
use std::io::Write;
use std::process::{Command, Stdio};

use serde_json::Value;
use tempfile::{TempDir, tempdir};

use super::*;

fn case() -> Value {
    serde_json::from_str(include_str!("../git_history_case.json")).unwrap()
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap()
}

#[test]
fn normalizes_only_z_suffixes_in_commit_dates() {
    for (date, expected) in [
        ("2026-01-01T00:00:00Z", "2026-01-01T00:00:00+00:00"),
        ("2026-01-01T00:00:00+00:00", "2026-01-01T00:00:00+00:00"),
        ("2026-01-01T00:00:00+02:00", "2026-01-01T00:00:00+02:00"),
    ] {
        assert_eq!(
            parse_commit_metadata(&format!("{date}\0release Z\0")),
            (expected.to_owned(), "release Z".to_owned())
        );
    }
}

fn git(repo: &Path, args: &[&str], date: &str, input: &[u8]) -> String {
    let mut child = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_AUTHOR_NAME", "Fixture")
        .env("GIT_AUTHOR_EMAIL", "fixture@example.invalid")
        .env("GIT_AUTHOR_DATE", date)
        .env("GIT_COMMITTER_NAME", "Fixture")
        .env("GIT_COMMITTER_EMAIL", "fixture@example.invalid")
        .env("GIT_COMMITTER_DATE", date)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(input).unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success(), "git {args:?}");
    String::from_utf8(output.stdout).unwrap().trim().to_string()
}

/// The repository of the case, and its commit ids by name.
fn repository(case: &Value) -> (TempDir, HashMap<String, String>) {
    let dir = tempdir().unwrap();
    let repo = dir.path();
    let mut ids: HashMap<String, String> = HashMap::new();
    git(repo, &["init", "-q", "-b", "main"], "", b"");
    for commit in case["commits"].as_array().unwrap() {
        let date = text(&commit["date"]);
        if let Some(from) = commit["branchFrom"].as_str() {
            git(
                repo,
                &["checkout", "-q", "-b", "side", &ids[from]],
                date,
                b"",
            );
        }
        for file in commit["remove"].as_array().into_iter().flatten() {
            fs::remove_file(repo.join(text(file))).unwrap();
        }
        for (file, content) in commit["write"].as_object().into_iter().flatten() {
            let path = repo.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text(content)).unwrap();
        }
        git(repo, &["add", "-A"], date, b"");
        // `git commit` rewrites bytes that are not UTF-8, so such a commit is a raw object.
        if let Some(digits) = commit["subjectHex"].as_str() {
            let who = format!(
                "Fixture <fixture@example.invalid> {} +0000",
                commit["epoch"]
            );
            let tree = git(repo, &["write-tree"], date, b"");
            let parent = git(repo, &["rev-parse", "HEAD"], date, b"");
            let mut raw =
                format!("tree {tree}\nparent {parent}\nauthor {who}\ncommitter {who}\n\n")
                    .into_bytes();
            raw.extend(hex::decode(digits).unwrap());
            raw.push(b'\n');
            let args = ["hash-object", "-t", "commit", "-w", "--stdin"];
            let id = git(repo, &args, date, &raw);
            git(repo, &["update-ref", "HEAD", &id], date, b"");
        } else {
            let message = text(&commit["subject"]).as_bytes();
            git(repo, &["commit", "-q", "-F", "-"], date, message);
        }
        let id = git(repo, &["rev-parse", "HEAD"], date, b"");
        ids.insert(text(&commit["name"]).to_string(), id);
        if commit["branchFrom"].is_string() {
            git(repo, &["checkout", "-q", "main"], date, b"");
        }
    }
    (dir, ids)
}

#[test]
fn malformed_diff_records_are_refused_as_typescript_does() {
    let case = case();
    for record in case["records"].as_array().unwrap() {
        let input = text(&record["input"]);
        let error = match text(&record["parser"]) {
            "nameStatus" => parse_name_status(input).err(),
            _ => parse_numstat(input).err(),
        };
        assert_eq!(error.as_deref(), record["error"].as_str(), "{input:?}");
    }
    let copied = parse_name_status("C75\0a\0b\0").unwrap();
    assert_eq!(
        serde_json::to_value(copied).unwrap(),
        case["copied"],
        "a copy is an added file"
    );
}

#[cfg(unix)]
#[test]
fn reading_history_starts_no_program_that_the_repository_configures() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempdir().unwrap();
    let repo = dir.path();
    let run = |args: &[&str]| git(repo, args, "2026-01-01T00:00:00Z", b"");
    let commit = |subject: &str| {
        fs::write(repo.join("a.ts"), subject).unwrap();
        run(&["add", "a.ts"]);
        run(&["commit", "-q", "-m", subject]);
    };
    run(&["init", "-q", "-b", "main"]);
    commit("base");
    let base = run(&["rev-parse", "HEAD"]);
    // One made-up signature of each kind Git verifies, each with its own verifying program.
    let kinds = ["PGP SIGNATURE", "SSH SIGNATURE", "SIGNED MESSAGE"];
    for kind in kinds {
        commit(kind);
        let signature = format!("gpgsig -----BEGIN {kind}-----\n \n AAAA\n -----END {kind}-----");
        let raw = run(&["cat-file", "commit", "HEAD"]);
        let signed = raw.replacen("\n\n", &format!("\n{signature}\n\n"), 1) + "\n";
        let args = ["hash-object", "-t", "commit", "-w", "--stdin"];
        let id = git(repo, &args, "", signed.as_bytes());
        run(&["update-ref", "HEAD", &id]);
    }
    let head = run(&["rev-parse", "HEAD"]);
    let ran = repo.join(".git/ran");
    for (key, name) in [
        ("gpg.program", "gpg"),
        ("gpg.ssh.program", "ssh"),
        ("gpg.x509.program", "x509"),
        ("diff.external", "external-diff"),
        ("diff.probe.textconv", "textconv"),
        ("diff.probe.command", "diff-command"),
        ("filter.probe.clean", "clean"),
        ("filter.probe.smudge", "smudge"),
        ("core.pager", "pager"),
    ] {
        let program = repo.join(format!(".git/run-{name}"));
        // It reads its input, so that Git, which writes the signed text to it, is not ended by a closed pipe.
        let script = format!(
            "#!/bin/sh\necho {name} >> '{}'\ncat > /dev/null\n",
            ran.display()
        );
        fs::write(&program, script).unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
        run(&["config", key, program.to_str().unwrap()]);
    }
    fs::write(repo.join(".git/signers"), "").unwrap();
    let signers = repo.join(".git/signers");
    run(&[
        "config",
        "gpg.ssh.allowedSignersFile",
        signers.to_str().unwrap(),
    ]);
    run(&["config", "log.showSignature", "true"]);
    fs::write(
        repo.join(".git/info/attributes"),
        "*.ts diff=probe filter=probe\n",
    )
    .unwrap();

    let plan = plan_history(repo, &base, &head, 3.0, 3.0).unwrap();
    let history = read_history(plan, &UserConfig::default(), None, &mut |_, _, _| {}).unwrap();
    let history = serde_json::to_value(history).unwrap();
    let subjects: Vec<_> = history["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|event| event["subject"].clone())
        .collect();
    assert_eq!(subjects, kinds);
    let started = fs::read_to_string(ran).unwrap_or_default();
    assert_eq!(started, "", "programs that ran");
}

#[test]
fn file_activity_matches_typescript() {
    let case = case();
    let (dir, ids) = repository(&case);
    let plan = plan_history(dir.path(), &ids["base"], &ids["head"], 3.0, 3.0).unwrap();
    let mut done = Vec::new();
    let history = read_history(plan, &UserConfig::default(), None, &mut |i, n, id| {
        done.push((i, n, id.to_string()));
    })
    .unwrap();
    assert_eq!(serde_json::to_value(history).unwrap(), case["files"]);
    let expected = ["link", "undo", "head"];
    assert_eq!(
        done,
        (1..)
            .zip(expected)
            .map(|(i, name)| (i, 3, ids[name].clone()))
            .collect::<Vec<_>>()
    );
}

#[test]
fn structural_history_analyses_only_the_commits_between_the_endpoints() {
    let case = case();
    let (dir, ids) = repository(&case);
    let config = UserConfig::default();
    let analysis =
        |id: &str| -> Analysis { serde_json::from_value(case["analyses"][id].clone()).unwrap() };
    let lent = |name: &str| {
        let id = &ids[name];
        (
            read_review_git(dir.path(), id, &config).unwrap(),
            analysis(id),
        )
    };
    let (base, head) = (lent("base"), lent("head"));
    let mut analysed = Vec::new();
    let mut analyze = |snapshot: &Snapshot| {
        let id = snapshot.revision.clone().unwrap();
        analysed.push(id.clone());
        Ok(analysis(&id))
    };
    let plan = plan_history(dir.path(), &ids["base"], &ids["head"], 200.0, 80.0).unwrap();
    let history = read_git_history_connector(
        plan,
        &config,
        Some(StructuralInputs {
            base: (&base.0, &base.1),
            head: (&head.0, &head.1),
            analyze: &mut analyze,
        }),
        &mut |_, _, _| {},
        None,
    )
    .unwrap()
    .facts;
    assert_eq!(serde_json::to_value(history).unwrap(), case["structural"]);
    assert_eq!(analysed, [ids["link"].clone(), ids["undo"].clone()]);

    let empty = plan_history(dir.path(), &ids["head"], &ids["head"], 200.0, 80.0).unwrap();
    let history = read_history(
        empty,
        &config,
        Some(StructuralInputs {
            base: (&head.0, &head.1),
            head: (&head.0, &head.1),
            analyze: &mut |_| panic!("an empty range analyses nothing"),
        }),
        &mut |_, _, _| {},
    )
    .unwrap();
    assert_eq!(serde_json::to_value(history).unwrap(), case["empty"]);
}

#[test]
fn ranges_are_refused_in_typescript_order() {
    let case = case();
    let (dir, ids) = repository(&case);
    for refusal in case["refusals"].as_array().unwrap() {
        // The options reach TypeScript as text read by `Number(…)`.
        let number = |key: &str| archlens_core::js::to_number(text(&refusal[key]));
        let error = plan_history(
            dir.path(),
            &ids[text(&refusal["base"])],
            &ids[text(&refusal["head"])],
            number("limit"),
            number("broadThreshold"),
        )
        .unwrap_err();
        assert_eq!(error, text(&refusal["error"]), "{refusal}");
    }
}
