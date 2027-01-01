//! With the current folder deleted, a relative path is refused and never looked up elsewhere. Each
//! case runs in a child process of this test, which deletes its own folder first.

use std::path::Path;
use std::process::Command;

use archlens_core::ReviewViewsData;
use archlens_store::connectors_host::read_manifest_dependency_hashes;
use archlens_store::local_inputs::{read_local_flows_file, read_local_links_connectors};
use archlens_store::manifest::load_inputs_from_manifest;
use archlens_store::review_page::{HtmlOptions, ViewerAssets, write_review_html};
use archlens_store::review_writer::{WrittenReview, write_review_tree};
use serde_json::Value;

const FILE: &str = "ARCHLENS_TEST_FILE";
const TEST: &str = "a_deleted_current_folder_is_an_error";
/// The system's words for a current folder that no longer has a name.
const GONE: &str = "No such file or directory (os error 2)";

/// `absolute` names a file that every reader refuses for what it holds.
fn in_a_deleted_folder(absolute: &str) {
    std::fs::remove_dir(std::env::current_dir().unwrap()).unwrap();
    // The same file as a relative path: a stand-in of `/` would find it.
    let relative = absolute.strip_prefix('/').unwrap();
    let read = |file: &str| {
        [
            read_local_flows_file(file).unwrap_err().error,
            read_local_links_connectors(&[file.to_string()], None).unwrap_err(),
            load_inputs_from_manifest(file, None).unwrap_err(),
            read_manifest_dependency_hashes(file, None)
                .unwrap_err()
                .detail,
        ]
    };
    for said in read(relative) {
        assert!(said.ends_with(GONE), "{said}");
    }
    for said in read(absolute) {
        assert!(!said.ends_with(GONE), "{said}");
    }

    let case: Value = serde_json::from_str(include_str!("../src/review_writer_case.json")).unwrap();
    let mut data: ReviewViewsData = serde_json::from_value(case["data"].clone()).unwrap();
    let written = WrittenReview {
        digest: "x".to_string(),
        json_chars: 1,
    };
    let assets = ViewerAssets {
        bundle: "b",
        style: "s",
        shell: "<main></main>",
        elk: "e",
    };
    for out in [".", "./rel"].map(Path::new) {
        assert!(write_review_tree(out, &mut data).is_err(), "{out:?}");
        let page = write_review_html(out, &data, &written, &assets, HtmlOptions::default());
        assert!(page.is_err(), "{out:?}");
    }
}

#[test]
fn a_deleted_current_folder_is_an_error() {
    if let Ok(file) = std::env::var(FILE) {
        return in_a_deleted_folder(&file);
    }
    let inputs = tempfile::tempdir().unwrap();
    let file = inputs.path().join("input.json");
    std::fs::write(&file, "[]").unwrap();
    let folder = tempfile::tempdir().unwrap();
    let child = Command::new(std::env::current_exe().unwrap())
        .args([TEST, "--exact"])
        .env(FILE, &file)
        .current_dir(folder.path())
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&child.stdout);
    assert!(
        child.status.success() && said.contains("1 passed"),
        "{said}{}",
        String::from_utf8_lossy(&child.stderr)
    );
    assert!(!folder.path().exists());
}
