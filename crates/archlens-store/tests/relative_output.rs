//! A review written to `.` or `./rel` reads back. The writing runs in a child process of this test,
//! so that no other test sees its working directory change.

use std::path::Path;
use std::process::Command;

use archlens_core::ReviewViewsData;
use archlens_store::read_review_report;
use archlens_store::review_index::ReviewIndex;
use archlens_store::review_page::{HtmlOptions, ViewerAssets, write_review_html};
use archlens_store::review_store::{read_review_value, visit_review};
use archlens_store::review_writer::write_review_tree;
use serde_json::Value;

const OUT: &str = "ARCHLENS_TEST_OUT";
const TEST: &str = "a_review_written_to_a_relative_folder_reads_back";

fn round_trip(out: &Path) {
    let case: Value = serde_json::from_str(include_str!("../src/review_writer_case.json")).unwrap();
    let mut data: ReviewViewsData = serde_json::from_value(case["data"].clone()).unwrap();
    assert!(data.history.is_some());
    let written = write_review_tree(out, &mut data).unwrap();
    let assets = ViewerAssets {
        bundle: "b",
        style: "s",
        shell: "<main></main>",
        elk: "e",
    };
    let refusal = write_review_html(out, &data, &written, &assets, HtmlOptions::default()).unwrap();
    assert_eq!(refusal, None);
    assert!(out.join("review.html").is_file());
    assert!(out.join("history.json").is_file());

    assert_eq!(read_review_report(out).unwrap().data, data);
    let (value, digest, _) = read_review_value(out).unwrap();
    assert_eq!(digest, written.digest);
    assert!(value["history"].is_object());
    let root = visit_review(out, &mut |_| true).unwrap();
    assert_eq!(root.digest, written.digest);
    assert!(root.history.is_some());
    assert_eq!(ReviewIndex::open(out).unwrap().digest(), written.digest);
}

#[test]
fn a_review_written_to_a_relative_folder_reads_back() {
    if let Ok(out) = std::env::var(OUT) {
        return round_trip(Path::new(&out));
    }
    for out in [".", "./rel"] {
        let folder = tempfile::tempdir().unwrap();
        let child = Command::new(std::env::current_exe().unwrap())
            .args([TEST, "--exact"])
            .env(OUT, out)
            .current_dir(folder.path())
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&child.stdout);
        assert!(
            child.status.success() && said.contains("1 passed"),
            "--out {out}: {said}{}",
            String::from_utf8_lossy(&child.stderr)
        );
        assert!(folder.path().join(out).join("report/folder.json").is_file());
    }
}
