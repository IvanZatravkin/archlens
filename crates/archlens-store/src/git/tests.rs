//! Expected values are what `dist/` of the TypeScript command gives for the same repository.

use super::GitCaptureError;
use super::directory::{capture_git_revisions, read_directory, read_review_directory};
use super::revisions::resolve_revision;
use super::snapshots::{read_git, read_review_git};
use archlens_types::{Config, Snapshot};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::process::Command;
use tempfile::{TempDir, tempdir};

fn git(repo: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(["-c", "user.name=t", "-c", "user.email=t@t"])
        .args(args)
        .output()
        .unwrap();
    assert!(output.status.success(), "{args:?}: {output:?}");
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

fn fixture() -> TempDir {
    let tmp = tempdir().unwrap();
    let d = tmp.path();
    git(d, &["init", "-q"]);
    let big = "x".repeat(40);
    let files: [(&str, &[u8]); 12] = [
        ("a.ts", b"export {}\n"),
        ("b.ctsx", b"b"),
        ("c.mjsx", b"c"),
        ("bom.js", "\u{feff}x".as_bytes()),
        ("bad.ts", &[0xff]),
        ("nul.md", b"a\0b"),
        ("logo.png", b"p"),
        ("Cargo.toml", b"[package]\n"),
        ("package.json", b"{}"),
        ("big.md", big.as_bytes()),
        ("old.md", b"moved file\n"),
        ("dist/out.js", b"o"),
    ];
    for (file, content) in files {
        fs::create_dir_all(d.join(file).parent().unwrap()).unwrap();
        fs::write(d.join(file), content).unwrap();
    }
    std::os::unix::fs::symlink("a.ts", d.join("link.ts")).unwrap();
    git(d, &["add", "-A"]);
    let gitlink = format!("160000,{},sub", "1".repeat(40));
    git(d, &["update-index", "--add", "--cacheinfo", &gitlink]);
    git(d, &["commit", "-qm", "one"]);
    fs::rename(d.join("old.md"), d.join("new.md")).unwrap();
    git(d, &["add", "old.md", "new.md"]);
    git(d, &["commit", "-qm", "two"]);
    tmp
}

fn limited() -> Config {
    Config {
        max_file_bytes: Some(32),
        ..Default::default()
    }
}

fn entries(snapshot: &Snapshot) -> Vec<(&str, &str, Option<u64>, &str)> {
    snapshot
        .entries
        .iter()
        .map(|e| {
            let mode = e.mode.as_deref().unwrap();
            (e.path.as_str(), mode, e.size, e.availability.as_str())
        })
        .collect()
}

fn names(snapshot: &Snapshot) -> Vec<&str> {
    snapshot.files.keys().map(String::as_str).collect()
}

fn message<T>(result: Result<T, GitCaptureError>) -> String {
    result.err().expect("an error").to_string()
}

#[test]
fn review_capture_classifies_every_tracked_entry() {
    let tmp = fixture();
    let snapshot = read_review_git(tmp.path(), "HEAD", &limited()).unwrap();
    assert_eq!(
        entries(&snapshot),
        [
            ("Cargo.toml", "100644", Some(10), "embedded"),
            ("a.ts", "100644", Some(10), "embedded"),
            ("b.ctsx", "100644", Some(1), "embedded"),
            ("bad.ts", "100644", Some(1), "binary"),
            ("big.md", "100644", Some(40), "oversize"),
            ("bom.js", "100644", Some(4), "embedded"),
            ("c.mjsx", "100644", Some(1), "embedded"),
            ("dist/out.js", "100644", Some(1), "excluded"),
            ("link.ts", "120000", Some(4), "symlink"),
            ("logo.png", "100644", Some(1), "binary"),
            ("new.md", "100644", Some(11), "embedded"),
            ("nul.md", "100644", Some(3), "binary"),
            ("package.json", "100644", Some(2), "embedded"),
            ("sub", "160000", None, "submodule"),
        ]
    );
    assert_eq!(snapshot.files["bom.js"], "\u{feff}x");
    assert_eq!(snapshot.files.len(), 7);
}

#[test]
fn source_capture_reads_scripts_and_compiler_configuration_only() {
    let tmp = fixture();
    let snapshot = read_git(tmp.path(), "HEAD", &limited()).unwrap();
    assert_eq!(
        names(&snapshot),
        [
            "a.ts",
            "b.ctsx",
            "bad.ts",
            "bom.js",
            "c.mjsx",
            "package.json"
        ]
    );
    assert_eq!(snapshot.files["bad.ts"], "\u{fffd}");
    assert_eq!(snapshot.inventory.unwrap().len(), 14);
}

#[test]
fn exceeded_limits_are_reported_in_typescript_order_and_words() {
    let tmp = fixture();
    let d = tmp.path();
    let config = |files, file, total| Config {
        max_files: files,
        max_file_bytes: file,
        max_total_bytes: total,
        ..Default::default()
    };
    let source = |c: Config| message(read_git(d, "HEAD", &c));
    let review = |c: Config| message(read_review_git(d, "HEAD", &c));
    assert_eq!(
        source(config(Some(1), Some(0), None)),
        "Snapshot exceeds maxFiles (6)"
    );
    assert_eq!(
        source(config(None, Some(0), None)),
        "Source exceeds maxFileBytes: a.ts"
    );
    assert_eq!(
        source(config(None, None, Some(3))),
        "Snapshot source exceeds byte budget (19)"
    );
    assert_eq!(
        review(config(Some(1), None, None)),
        "Text capture exceeds maxFiles; inventory is not silently truncated."
    );
    assert_eq!(
        review(config(None, None, Some(3))),
        "Text capture exceeds maxTotalBytes; supply explicit limits/exclusions."
    );
}

#[test]
fn revision_pairs_keep_their_names_and_renames() {
    let tmp = fixture();
    let d = tmp.path();
    let pair = capture_git_revisions(d, Some("HEAD~1"), None, false, &Config::default()).unwrap();
    assert_eq!(
        (pair.base.label, pair.head.label),
        ("HEAD~1".into(), "HEAD".into())
    );
    assert_eq!(
        pair.renames,
        BTreeMap::from([("new.md".to_string(), "old.md".to_string())])
    );
}

#[test]
fn subtree_revision_pairs_scope_checkout_renames_to_captured_paths() {
    let tmp = tempdir().unwrap();
    let root = tmp.path();
    let package = root.join("pkg");
    git(root, &["init", "-q"]);
    fs::create_dir(&package).unwrap();
    fs::write(
        root.join("old.ts"),
        "export function root() { return 1; }\n",
    )
    .unwrap();
    fs::write(
        root.join("incoming.ts"),
        "export function inbound() { return 2; }\n",
    )
    .unwrap();
    git(root, &["add", "-A"]);
    git(root, &["commit", "-qm", "base"]);
    let base = git(root, &["rev-parse", "HEAD"]);
    git(root, &["mv", "old.ts", "new.ts"]);
    git(root, &["mv", "incoming.ts", "pkg/in.ts"]);
    fs::write(
        package.join("new.ts"),
        "export function added() { return 3; }\n",
    )
    .unwrap();
    git(root, &["add", "-A"]);
    git(root, &["commit", "-qm", "head"]);
    let head = git(root, &["rev-parse", "HEAD"]);

    let pair = capture_git_revisions(
        &package,
        Some(&base),
        Some(&head),
        false,
        &Config::default(),
    )
    .unwrap();
    assert_eq!(
        pair.renames,
        BTreeMap::from([("in.ts".to_string(), "incoming.ts".to_string())])
    );
    assert_eq!(
        pair.head.files["new.ts"],
        "export function added() { return 3; }\n"
    );
}

#[test]
fn refused_revisions_and_paths_are_worded_as_typescript_does() {
    let tmp = fixture();
    let d = tmp.path();
    assert_eq!(
        message(read_review_git(d, "", &Config::default())),
        "Invalid Git revision"
    );
    assert_eq!(
        message(resolve_revision(d, "nope")),
        format!(
            "Command failed: git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c gc.auto=0 -c maintenance.auto=false -C {} rev-parse --verify --end-of-options nope^{{commit}}\nfatal: Needed a single revision\n",
            d.display()
        )
    );
    let blob = git(d, &["hash-object", "-w", "a.ts"]);
    let drive = format!("100644,{blob},c:x.ts");
    git(d, &["update-index", "--add", "--cacheinfo", &drive]);
    git(d, &["commit", "-qm", "drive"]);
    assert_eq!(
        message(read_review_git(d, "HEAD", &Config::default())),
        "Unsafe repository path: \"c:x.ts\""
    );
}

#[test]
fn directory_captures_list_in_locale_order() {
    let tmp = fixture();
    let d = tmp.path();
    let source = read_directory(d, "L", &limited()).unwrap();
    assert_eq!(
        source.inventory.as_ref().unwrap(),
        &[
            "a.ts",
            "b.ctsx",
            "bad.ts",
            "big.md",
            "bom.js",
            "c.mjsx",
            "Cargo.toml",
            "logo.png",
            "new.md",
            "nul.md",
            "package.json"
        ]
    );
    assert_eq!(
        names(&source),
        [
            "a.ts",
            "b.ctsx",
            "bad.ts",
            "bom.js",
            "c.mjsx",
            "package.json"
        ]
    );
    let review = read_review_directory(d, "L", &limited()).unwrap();
    let listed: Vec<_> = review.entries.iter().map(|e| e.path.as_str()).collect();
    assert_eq!(
        listed,
        [
            "a.ts",
            "b.ctsx",
            "bad.ts",
            "big.md",
            "bom.js",
            "c.mjsx",
            "Cargo.toml",
            "dist/out.js",
            "link.ts",
            "logo.png",
            "new.md",
            "nul.md",
            "package.json"
        ]
    );
    assert_eq!(
        message(read_review_directory(&d.join("no"), "L", &limited())),
        format!(
            "ENOENT: no such file or directory, scandir '{}/no'",
            d.display()
        )
    );
}

/// The request and the answer are each larger than a pipe buffer.
#[test]
fn a_large_batch_read_does_not_block() {
    let tmp = tempdir().unwrap();
    let d = tmp.path();
    git(d, &["init", "-q"]);
    for i in 0..2000 {
        fs::write(d.join(format!("f{i}.ts")), format!("{i:->100}")).unwrap();
    }
    git(d, &["add", "-A"]);
    git(d, &["commit", "-qm", "many"]);
    let snapshot = read_review_git(d, "HEAD", &Config::default()).unwrap();
    assert_eq!(snapshot.files.len(), 2000);
    assert_eq!(snapshot.files["f1999.ts"], format!("{:->100}", 1999));
}
