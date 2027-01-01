use std::fs;

use archlens_core::util::hash;
use indexmap::IndexMap;
use serde_json::{Value, json};

use super::*;

mod measured;

/// Expected values are what `loadInputsFromManifest` gives for the same files.
#[test]
fn flat_runtime_entries_load_as_one_runtime_with_companion_revisions() {
    let files = [
        (
            "p.cpuprofile",
            r#"{"nodes":[{"id":1,"callFrame":{}}],"samples":[1],"extra":1.0}"#,
        ),
        ("out/a.js", "x\n"),
        (
            "out/a.js.map",
            r#"{"version":3,"sources":["../src/a.ts"],"sourcesContent":["y"],"mappings":"AAAA"}"#,
        ),
    ];
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir(dir.path().join("out")).unwrap();
    for (name, text) in files {
        fs::write(dir.path().join(name), text).unwrap();
    }
    let [profile, bundle, map] = files.map(|(_, text)| hash(text));
    let manifest = json!({"schemaVersion": 1, "revision": "abc123", "inputs": [
        {"kind": "cpuprofile", "path": "p.cpuprofile", "sha256": profile},
        {"kind": "bundle", "path": "out/a.js", "sha256": bundle, "revision": "ffff"},
        {"kind": "source-map", "path": "out/a.js.map", "sha256": map},
    ]});
    let path = dir.path().join("m.json");
    fs::write(&path, manifest.to_string()).unwrap();
    let path = path.to_str().unwrap();
    let mut context = CaptureContext {
        head_revision: Some("abc123".to_string()),
        ..CaptureContext::default()
    };

    assert_eq!(
        load_inputs_from_manifest(path, Some(&context)).unwrap_err(),
        "runtime: revision mismatch (ffff does not match capture head revision abc123). Pass --allow-revision-mismatch to proceed."
    );

    context.allow_revision_mismatch = true;
    context.captured_files = Some(IndexMap::from([("src/a.ts".to_string(), "y".to_string())]));
    let loaded = load_inputs_from_manifest(path, Some(&context)).unwrap();
    let runtime = loaded.runtime.unwrap();
    assert_eq!(
        serde_json::to_value(&runtime.checks).unwrap(),
        json!({
            "revision": {"status": "mismatch", "expectedRevision": "abc123", "actualRevision": "ffff",
                "detail": "companion bundle (out/a.js) revision ffff does not match capture head abc123"},
            "content": {"status": "matched", "kind": "embedded-source", "matchedFiles": 1, "mappedFiles": 1},
            "presence": "present",
            "schema": "accepted",
            "inputs": [
                {"kind": "cpuprofile", "path": "p.cpuprofile", "presence": "present", "schema": "accepted", "bytes": 61},
                {"kind": "source-map", "path": "out/a.js.map", "presence": "present", "schema": "accepted", "bytes": 80},
                {"kind": "bundle", "path": "out/a.js", "presence": "present", "schema": "accepted",
                    "detail": "companion bundle (out/a.js): Revision: mismatch (ffff does not match capture head abc123)."},
            ],
            "missingInputs": [{"kind": "v8-coverage", "reason": "missing",
                "impact": "Call counts are omitted (coverageMissing=true)."}],
        })
    );
    assert_eq!(
        runtime.status_lines,
        [
            "Revision: mismatch (ffff does not match capture head abc123). companion bundle (out/a.js) revision ffff does not match capture head abc123.",
            "Content check: 1 of 1 mapped files match captured blobs.",
            "Missing input: v8-coverage (Call counts are omitted (coverageMissing=true)).",
        ]
    );
}

#[test]
fn every_measured_kind_loads_and_test_mappings_join_the_test_results() {
    let (_dir, path, mut context) = measured::setup_all_kinds();
    let path = path.to_str().unwrap();

    assert_eq!(
        load_inputs_from_manifest(path, Some(&context)).unwrap_err(),
        "test-file-coverage: revision mismatch (ffff does not match capture head revision abc123). embedded revision ffff conflicts with declared revision abc123. Pass --allow-revision-mismatch to proceed."
    );

    context.allow_revision_mismatch = true;
    let loaded = load_inputs_from_manifest(path, Some(&context)).unwrap();
    assert_eq!(
        serde_json::to_value(&loaded.results).unwrap(),
        measured::expected_results()
    );
    assert_eq!(
        (
            loaded.test_results.len(),
            loaded.spans.is_some(),
            loaded.gates.len(),
            loaded.gpu_frame.len()
        ),
        (1, true, 1, 1)
    );
}

#[cfg(unix)]
#[test]
fn manifest_containment_judges_by_real_path_and_names_the_flag() {
    let root = tempfile::tempdir().unwrap();
    let (list_dir, outside) = (root.path().join("list"), root.path().join("outside"));
    fs::create_dir_all(list_dir.join("a/b")).unwrap();
    fs::create_dir_all(&outside).unwrap();
    let real_list = fs::canonicalize(&list_dir).unwrap().display().to_string();
    let outside_file = outside.join("gates.json");
    fs::write(list_dir.join("a/gates.json"), "{}").unwrap();
    fs::write(&outside_file, "{}").unwrap();
    std::os::unix::fs::symlink(&outside_file, list_dir.join("link.json")).unwrap();
    std::os::unix::fs::symlink(&outside, list_dir.join("linkdir")).unwrap();
    std::os::unix::fs::symlink(outside.join("missing.json"), list_dir.join("dangling.json"))
        .unwrap();
    let (sha, manifest) = (hash("{}"), list_dir.join("inputs.json"));
    let check = |inputs: Value| {
        fs::write(
            &manifest,
            json!({ "schemaVersion": 1, "inputs": inputs }).to_string(),
        )
        .unwrap();
        check_manifest_inputs_inside_folder(manifest.to_str().unwrap())
    };
    assert!(check(json!([{ "kind": "gates", "path": "a/gates.json", "sha256": sha }])).is_ok());
    for bad in [
        "../outside/gates.json",
        outside_file.to_str().unwrap(),
        "link.json",
        "linkdir/gates.json",
        "dangling.json",
    ] {
        let err = check(json!([{ "kind": "gates", "path": bad, "sha256": sha }])).unwrap_err();
        assert!(
            err.contains(bad)
                && err.contains(&real_list)
                && err.contains("--allow-external-inputs"),
            "{bad}: {err}"
        );
    }

    // Nested runtime manifests (both `runtime` and other RUNTIME_KINDS without flat cpuprofile)
    // must stay inside the top-level manifest folder, checked under each name's own directory.
    let nested_text =
        r#"{"schemaVersion":1,"cpuProfilePath":"../../secret.cpuprofile","bundles":[]}"#;
    let nested_sha = hash(nested_text);
    fs::write(list_dir.join("a/rt.json"), nested_text).unwrap();
    fs::write(list_dir.join("a/b/rt.json"), nested_text).unwrap();
    std::os::unix::fs::symlink(list_dir.join("a/b/rt.json"), list_dir.join("rt2.json")).unwrap();
    for inputs in [
        json!([{ "kind": "runtime", "path": "a/rt.json", "sha256": nested_sha }]),
        json!([{ "kind": "v8-coverage", "path": "a/rt.json", "sha256": nested_sha }]),
        json!([
            { "kind": "v8-coverage", "path": "a/b/rt.json", "sha256": nested_sha },
            { "kind": "source-map", "path": "rt2.json", "sha256": nested_sha }
        ]),
    ] {
        let err = check(inputs).unwrap_err();
        assert!(
            err.contains("../../secret.cpuprofile")
                && err.contains(&real_list)
                && err.contains("--allow-external-inputs"),
            "{err}"
        );
    }
    assert!(
        check_manifest_inputs_inside_folder(list_dir.join("absent.json").to_str().unwrap()).is_ok()
    );
}

#[cfg(unix)]
#[test]
fn manifest_containment_allows_missing_file_via_linked_folder_and_refuses_dangling_link() {
    let root = tempfile::tempdir().unwrap();
    let (real_dir, link_dir, outside) = (
        root.path().join("real"),
        root.path().join("ln"),
        root.path().join("outside"),
    );
    fs::create_dir_all(&real_dir).unwrap();
    fs::create_dir_all(&outside).unwrap();
    std::os::unix::fs::symlink(&real_dir, &link_dir).unwrap();
    fs::write(real_dir.join("p.cpuprofile"), "{}").unwrap();
    std::os::unix::fs::symlink(outside.join("missing.json"), real_dir.join("dangling.json"))
        .unwrap();
    let manifest = link_dir.join("runtime.json");
    let check = |coverage: &str| {
        fs::write(
            &manifest,
            json!({
                "schemaVersion": 1,
                "cpuProfilePath": "p.cpuprofile",
                "coveragePath": coverage,
                "bundles": []
            })
            .to_string(),
        )
        .unwrap();
        check_manifest_inputs_inside_folder(manifest.to_str().unwrap())
    };
    assert!(check("cov.json").is_ok());
    assert!(check("../outside/cov.json").is_err());
    assert!(check("dangling.json").is_err());
}
