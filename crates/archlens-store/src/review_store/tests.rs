use super::*;
use crate::review_writer::write_review_tree;
use archlens_core::model::ReviewSummary;
use archlens_engine::sha256_hex as sha256_bytes;
use serde_json::json;
use tempfile::tempdir;

#[test]
fn write_and_read_review_tree_roundtrips_and_detects_tampering() {
    let tmp = tempdir().unwrap();
    let out = tmp.path().join("rev");
    let case: Value = serde_json::from_str(include_str!("../review_writer_case.json")).unwrap();
    let mut data: ReviewViewsData = serde_json::from_value(case["data"].clone()).unwrap();
    let written = write_review_tree(&out, &mut data).unwrap();
    let (restored, digest, _) = read_review_value(&out).unwrap();
    assert_eq!(written.digest, digest);
    assert_eq!(restored, serde_json::to_value(&data).unwrap());

    // Tampering with items.ndjson must fail verification
    fs::write(out.join("report/after/items.ndjson"), "tampered\n").unwrap();
    assert!(read_review_value(&out).is_err());
}

/// The files are what `writeReviewReport` wrote for this data, so that a mistake the Rust writer
/// and reader share is still noticed.
#[test]
fn a_review_typescript_wrote_is_read_as_it_was_written() {
    let case: Value = serde_json::from_str(include_str!("../review_store_case.json")).unwrap();
    let tmp = tempdir().unwrap();
    for (name, text) in case["files"].as_object().unwrap() {
        let file = tmp.path().join(name);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text.as_str().unwrap()).unwrap();
    }
    let read = read_review_report(tmp.path()).unwrap();
    let data: ReviewViewsData = serde_json::from_value(case["data"].clone()).unwrap();
    assert_eq!(read.data, data);
    assert_eq!(read.digest, case["digest"].as_str().unwrap());
    assert_eq!(read.json_chars as u64, case["jsonChars"]);
    assert_eq!(read_review_value(tmp.path()).unwrap().0, case["data"]);
}

#[test]
fn a_line_reads_as_json_parse_reads_it() {
    let deep = format!(
        r#"{{"f":"node","i":0,"v":{}{}}}"#,
        "[".repeat(200),
        "]".repeat(200)
    );
    for line in [
        r#"{"f":"node","i":0,"v":{"b":1.0,"2":-0,"a":[9007199254740993]}}"#,
        r#"{"f":"node","f":"edge","i":0,"v":{"a":1,"a":2}}"#,
        r#"{"f":"node","i":1.0,"v":1}"#,
        r#"{"f":"node","i":0,"v":"\ud800"}"#,
        r#"{"f":"node","i":0,"v":1e999}"#,
        r#"{"f":"node","i":0,"v":1,"other":1e999}"#,
        r#"["node",null,null,0,1.0]"#,
        r#"{"f":"node","i":-1,"v":1}"#,
        r#"{"f":"node","i":0}"#,
        "{",
        &deep,
    ] {
        let written =
            |record: Option<StoredRecord>| record.map(|r| serde_json::to_string(&r).unwrap());
        let by_json_parse = json_parse(line)
            .ok()
            .and_then(|value| serde_json::from_value(value).ok());
        assert_eq!(
            written(parse_record(line)),
            written(by_json_parse),
            "{line}"
        );
    }
}

#[test]
fn html_length_counts_utf16_units_and_five_more_for_each_escape() {
    let text = "a<b>&c \u{e9}\u{2014}\u{2028}\u{2029}\u{1d11e}\u{ffff}";
    let escapes = text
        .chars()
        .filter(|&c| matches!(c, '<' | '>' | '&' | '\u{2028}' | '\u{2029}'))
        .count();
    assert_eq!(html_chars(text), text.encode_utf16().count() + 5 * escapes);
}

/// A report of one folder, its digests matching whatever `lines` say.
fn report(lines: &[&str]) -> tempfile::TempDir {
    let tmp = tempdir().unwrap();
    let items: String = lines.iter().map(|line| format!("{line}\n")).collect();
    let meta = json!({
        "label": "", "diagnostics": [], "scope": "", "inventory": [],
        "metrics": {"files": 0, "nodes": 0, "edges": 0, "calls": 0, "resolvedCalls": 0}
    });
    let top = json!({
        "format": REVIEW_TREE_FORMAT,
        "path": "",
        "digest": sha256_bytes(items.as_bytes()),
        "records": lines.len(),
        "children": [],
        "repository": {
            "schemaVersion": 3, "title": "t", "inventoryComplete": true, "note": "",
            "artifacts": [],
            // As written on 29 November 2026: a crate graph without modules and uses.
            "rust": {"head": {"revision": "a", "workspaces": [], "crates": [], "edges": [], "limits": []}, "changes": []},
            "review": {
                "schemaVersion": 3, "toolVersion": "", "title": "t", "fingerprint": "",
                "base": meta, "head": meta, "nodes": [], "edges": [], "files": [],
                "findings": [], "unknowns": {"base": [], "head": []},
                "sources": {"base": {}, "head": {}},
                "summary": serde_json::to_value(ReviewSummary::default()).unwrap(),
                "limitations": []
            }
        }
    });
    fs::create_dir(tmp.path().join("report")).unwrap();
    fs::write(tmp.path().join("report/items.ndjson"), items).unwrap();
    fs::write(tmp.path().join("report/folder.json"), top.to_string()).unwrap();
    tmp
}

/// Each name has a sound folder where it points, so only the refusal of the name keeps it
/// from being read.
#[test]
fn a_manifest_naming_a_child_outside_its_folder_is_refused() {
    for name in ["..", ".", "/etc", "a/b", "a\\b"] {
        let tmp = report(&[]);
        let root = tmp.path().join("report");
        let text = fs::read_to_string(root.join("folder.json")).unwrap();
        let mut top: Value = serde_json::from_str(&text).unwrap();
        let mut digest = top["digest"].clone();
        // For `.` the child is the root manifest itself, which cannot hold its own digest.
        if name != "." {
            let dir = PathBuf::from(path_join(&[&root.to_string_lossy(), name]));
            fs::create_dir_all(&dir).unwrap();
            let child =
                json!({"path": name, "digest": sha256_bytes(b""), "records": 0, "children": []})
                    .to_string();
            fs::write(dir.join("items.ndjson"), "").unwrap();
            fs::write(dir.join("folder.json"), &child).unwrap();
            digest = json!(sha256_bytes(child.as_bytes()));
        }
        top["children"] = json!([{"name": name, "digest": digest}]);
        fs::write(root.join("folder.json"), top.to_string()).unwrap();

        // The report/ folder itself is given, so that a folder beside it, where `..` points, does
        // not make the whole report look like one folder of another.
        let refusal = read_review_value(&root).unwrap_err().to_string();
        assert!(
            refusal.starts_with("Review report folder \".\" in "),
            "{name}: {refusal}"
        );
    }
}

#[test]
fn typed_reading_gives_the_report_the_json_reading_gives() {
    let tmp = report(&[
        r#"{"f":"source","s":"head","k":"b.ts","i":1,"v":"b"}"#,
        r#"{"f":"source","s":"head","k":"a.ts","i":0,"v":"a"}"#,
        r#"{"f":"inventory","s":"base","i":0,"v":"a.ts"}"#,
        r#"{"f":"rust.crate","s":"head","i":0,"v":{"id":"c","manifest":"Cargo.toml","line":1,"external":0}}"#,
    ]);
    let typed = read_typed(tmp.path()).expect("a sound report");
    let (value, digest, json_chars) = read_review_value(tmp.path()).unwrap();
    assert_eq!(typed.data, review_data(&value, tmp.path()).unwrap());
    assert_eq!((typed.digest, typed.json_chars), (digest, json_chars));
    assert_eq!(
        typed.data.review.sources.head.keys().next().unwrap(),
        "a.ts"
    );
}

#[test]
fn typed_reading_takes_no_report_the_json_reading_refuses() {
    let source = r#"{"f":"source","s":"head","k":"a.ts","i":0,"v":"a"}"#;
    for lines in [
        // A missing index, a repeated one, an unknown family, a wrong side.
        vec![r#"{"f":"inventory","s":"base","i":1,"v":"a.ts"}"#],
        vec![source, source],
        vec![r#"{"f":"other","i":0,"v":1}"#],
        vec![r#"{"f":"node","s":"base","i":0,"v":{}}"#],
        // A wrong value, records the report has no container for, a damaged line.
        vec![r#"{"f":"inventory","s":"base","i":0,"v":1}"#],
        vec![
            r#"{"f":"rust.crate","s":"base","i":0,"v":{"id":"c","manifest":"Cargo.toml","line":1,"external":0}}"#,
        ],
        vec!["{"],
    ] {
        let tmp = report(&lines);
        assert!(read_typed(tmp.path()).is_none(), "{lines:?}");
        assert!(read_review_report(tmp.path()).is_err(), "{lines:?}");
    }
}

#[test]
fn a_missing_field_is_named_with_the_report_and_its_path() {
    let value = json!({"schemaVersion": 3, "history": {"events": []}});
    assert_eq!(
        review_data(&value, Path::new("reviews/pr"))
            .unwrap_err()
            .to_string(),
        "Invalid ReviewViewsData in reviews/pr at history: missing field `schemaVersion`"
    );
}

#[test]
fn partial_reviews_with_empty_decisions_or_missing_title_are_accepted() {
    let tmp = report(&[]);
    let folder = tmp.path().join("report/folder.json");
    let mut top: Value = serde_json::from_str(&fs::read_to_string(&folder).unwrap()).unwrap();
    let repo = top["repository"].as_object_mut().unwrap();
    repo.remove("title");
    repo.remove("note");
    repo.remove("inventoryComplete");
    repo.insert("decisions".to_string(), json!({}));
    fs::write(&folder, top.to_string()).unwrap();

    let stored = read_review_report(tmp.path()).unwrap();
    assert_eq!(stored.data.title, "repository");
    assert_eq!(stored.data.note, "");
    assert!(!stored.data.inventory_complete);
    assert!(stored.data.decisions.is_none());
}

/// The wording is what `readReviewReport` throws for the same paths.
#[test]
fn unreadable_reports_fail_with_the_typescript_wording() {
    let tmp = tempdir().unwrap();
    let missing = tmp.path().join("none");
    assert_eq!(
        read_review_value(&missing).unwrap_err().to_string(),
        format!(
            "ENOENT: no such file or directory, stat '{}'",
            missing.display()
        )
    );
    assert_eq!(
        read_review_value(tmp.path()).unwrap_err().to_string(),
        old_format(&tmp.path().to_string_lossy()).to_string()
    );
}

#[test]
fn before_m13_directory_read_keeps_store_override() {
    let error = std::io::Error::from(std::io::ErrorKind::IsADirectory);
    let super::ReviewStoreError::Invalid(message) = fs_failure(&error, "open", "/review") else {
        panic!("directory read must be an invalid review")
    };
    assert_eq!(message, "EISDIR: illegal operation on a directory, read");
}
