//! `archlens report check … 2>&1 | head` closes both streams before the command is done.

use std::path::Path;
use std::process::{Command, Stdio};

fn output(command: &mut Command) -> String {
    let done = command.output().unwrap();
    assert!(done.status.success(), "{command:?}");
    String::from_utf8(done.stdout).unwrap()
}

fn git(repo: &Path, args: &[&str]) {
    let identity = ["-c", "user.name=t", "-c", "user.email=t@t"];
    output(
        Command::new("git")
            .arg("-C")
            .arg(repo)
            .args(identity)
            .args(args),
    );
}

#[test]
fn a_closed_stderr_leaves_the_exit_code_of_the_result() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    std::fs::write(repo.join("a.ts"), "export const a = 1;\n").unwrap();
    git(&repo, &["add", "a.ts"]);
    git(&repo, &["commit", "-qm", "a", "--", "a.ts"]);

    let report = |command: &str| {
        let mut run = Command::new(env!("CARGO_BIN_EXE_archlens"));
        run.args(["report", command, "--no-cache", "--repo"])
            .arg(&repo);
        run
    };
    let facts = output(&mut report("facts"));
    let value = |name: &str| {
        let line = facts.lines().find_map(|line| line.strip_prefix(name));
        line.unwrap().to_string()
    };
    let revision = value("revision: ");
    let passes = format!(
        "format: archlens-report/1\nbaseRevision: {revision}\nheadRevision: {revision}\n\
         fingerprint: {}\ntitle: t\n",
        value("fingerprint: ")
    );
    for (text, expected) in [(passes.as_str(), 0), ("title: t\n", 1)] {
        let path = dir.path().join("report.yaml");
        std::fs::write(&path, text).unwrap();
        // the reading end is closed before the command starts, so its first line already fails
        let (reader, writer) = std::io::pipe().unwrap();
        drop(reader);
        let status = report("check")
            .arg("--report")
            .arg(&path)
            .stdout(Stdio::null())
            .stderr(writer)
            .status()
            .unwrap();
        assert_eq!(status.code(), Some(expected), "{text}");
    }
}
