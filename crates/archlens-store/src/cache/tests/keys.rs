use std::fs;

use super::super::keys::{BundleKeyInput, bundle_cache_key, hash_manifest};
use super::super::layout::{ProducerIdentity, resolve_cache_layout};
use super::producer;
use archlens_engine::sha256_hex;
use serde_json::json;
use tempfile::tempdir;

#[test]
fn producer_identity_depends_on_source_and_compiler_digests() {
    let producer = producer();
    assert_ne!(
        producer,
        ProducerIdentity::from_source_hash("other-source", "test-tsrs")
    );
    assert_ne!(
        producer,
        ProducerIdentity::from_source_hash("test-source", "other-tsrs")
    );
}

#[test]
fn containment_and_cache_key_use_the_same_manifests_as_both_capture_sides() {
    use crate::manifest::{
        check_manifest_inputs_inside_folder, load_inputs_from_manifest, with_manifest_reads,
    };
    use archlens_core::connectors::checks::CaptureContext;
    let dir = tempdir().unwrap();
    let path = dir.path().join("inputs.json");
    let name = path.to_str().unwrap();
    let nested = dir.path().join("capture.json");
    let capture = r#"{"schemaVersion":1,"cpuProfilePath":"p","revision":"abc123","bundles":[]}"#;
    let outer = json!({"schemaVersion":1,"inputs":[
        {"kind":"runtime-manifest","path":"capture.json","sha256":sha256_hex(capture)}
    ]})
    .to_string();
    fs::write(&path, &outer).unwrap();
    fs::write(&nested, capture).unwrap();

    with_manifest_reads(|| {
        check_manifest_inputs_inside_folder(name).unwrap();
        fs::write(&path, "{}").unwrap();
        fs::write(&nested, "{}").unwrap();
        assert_eq!(
            hash_manifest(&path),
            Some(json!({
                "sha256":sha256_hex(&outer),"refs":[["capture.json",sha256_hex(capture)],["p",null]]
            }))
        );
        let mut context = CaptureContext {
            head_revision: Some("abc123".into()),
            ..CaptureContext::default()
        };
        let loaded = load_inputs_from_manifest(name, Some(&context)).unwrap();
        let result = loaded.runtime.unwrap();
        assert_eq!(result.checks.revision.status, "matched");
        assert_eq!(result.checks.inputs[0].kind, "cpuprofile");
        assert_eq!(result.checks.presence, "missing");
        context.head_revision = Some("ffff".into());
        context.revision_side = Some("base".into());
        assert_eq!(
            load_inputs_from_manifest(name, Some(&context)).unwrap_err(),
            "runtime: revision mismatch (abc123 does not match capture base revision ffff). Pass --allow-revision-mismatch to proceed."
        );
    });
    assert_eq!(hash_manifest(&path), None);
}

#[test]
fn manifest_data_change_after_keying_is_refused() {
    use crate::manifest::{
        check_manifest_inputs_inside_folder, load_inputs_from_manifest, with_manifest_reads,
    };
    let dir = tempdir().unwrap();
    let manifest = dir.path().join("inputs.json");
    let data = dir.path().join("coverage.json");
    fs::write(&data, b"old bytes").unwrap();
    fs::write(
        &manifest,
        json!({"schemaVersion":1,"inputs":[{"kind":"coverage","path":"coverage.json","sha256":sha256_hex("old bytes")}]})
            .to_string(),
    )
    .unwrap();

    with_manifest_reads(|| {
        check_manifest_inputs_inside_folder(manifest.to_str().unwrap()).unwrap();
        assert!(hash_manifest(&manifest).is_some());
        fs::write(&data, b"new bytes").unwrap();
        let failure = load_inputs_from_manifest(manifest.to_str().unwrap(), None).unwrap_err();
        assert!(failure.contains("changed after its report cache key"));
    });
}

#[cfg(unix)]
#[test]
fn manifest_data_symlink_replacement_after_keying_is_refused() {
    use crate::manifest::{
        check_manifest_inputs_inside_folder, load_inputs_from_manifest, with_manifest_reads,
    };
    let dir = tempdir().unwrap();
    let inputs = dir.path().join("inputs");
    let outside = dir.path().join("outside");
    fs::create_dir(&inputs).unwrap();
    fs::create_dir(&outside).unwrap();
    let manifest = inputs.join("inputs.json");
    let data = inputs.join("coverage.json");
    let outside_data = outside.join("coverage.json");
    fs::write(&data, b"inside").unwrap();
    fs::write(&outside_data, b"outside").unwrap();
    fs::write(
        &manifest,
        json!({"schemaVersion":1,"inputs":[{"kind":"coverage","path":"coverage.json","sha256":sha256_hex("inside")}]})
            .to_string(),
    )
    .unwrap();

    with_manifest_reads(|| {
        check_manifest_inputs_inside_folder(manifest.to_str().unwrap()).unwrap();
        assert!(hash_manifest(&manifest).is_some());
        fs::remove_file(&data).unwrap();
        std::os::unix::fs::symlink(&outside_data, &data).unwrap();
        let failure = load_inputs_from_manifest(manifest.to_str().unwrap(), None).unwrap_err();
        assert!(failure.contains("changed after manifest containment"));
    });
}

#[test]
fn bundle_key_covers_the_files_an_inputs_manifest_names() {
    let tmp = tempdir().unwrap();
    let manifest = tmp.path().join("inputs.json");
    let nested = tmp.path().join("coverage.json");
    fs::write(
        &manifest,
        r#"{"schemaVersion":1,"cpuProfilePath":"coverage.json","bundles":[]}"#,
    )
    .unwrap();
    fs::write(&nested, "1").unwrap();
    let layout = resolve_cache_layout(producer(), None, true, None, None).unwrap();
    let config = json!({ "include": ["a"], "exclude": ["b"] });
    let input = BundleKeyInput {
        base_revision: "a",
        head_revision: "b",
        repo_prefix: "",
        base_supplied: true,
        config: &config,
        allow_revision_mismatch: false,
        repo_title: "r",
        inputs_path: Some(&manifest),
        inputs_base_path: None,
    };
    let first = bundle_cache_key(&layout, &input).unwrap().unwrap();
    assert_eq!(first.len(), 64);
    fs::write(&nested, "2").unwrap();
    let second = bundle_cache_key(&layout, &input).unwrap().unwrap();
    assert_ne!(second, first);
    let reordered = json!({ "exclude": ["b"], "include": ["a"] });
    let input = BundleKeyInput {
        config: &reordered,
        ..input
    };
    assert_ne!(bundle_cache_key(&layout, &input).unwrap().unwrap(), second);

    // Lone surrogate and invalid UTF-8 still hash referenced files (as JSON.parse does).
    let profile = tmp.path().join("p.cpuprofile");
    for raw in [
            b"{\"schemaVersion\":1,\"command\":\"node \\ud800\",\"cpuProfilePath\":\"p.cpuprofile\",\"bundles\":[]}".as_slice(),
            b"{\"schemaVersion\":1,\"command\":\"node a\xff\",\"cpuProfilePath\":\"p.cpuprofile\",\"bundles\":[]}".as_slice(),
        ] {
            fs::write(&manifest, raw).unwrap();
            fs::write(&profile, "v1").unwrap();
            let k1 = bundle_cache_key(&layout, &input).unwrap().unwrap();
            fs::write(&profile, "v2").unwrap();
            let k2 = bundle_cache_key(&layout, &input).unwrap().unwrap();
            assert_ne!(k1, k2);
        }

    // Unparseable manifest disables caching instead of omitting references.
    fs::write(&manifest, b"{not json").unwrap();
    assert_eq!(bundle_cache_key(&layout, &input).unwrap(), None);
    // Valid JSON that fails manifest validation disables caching instead of guessing keys.
    fs::write(&manifest, b"{\"unknown\":true}").unwrap();
    assert_eq!(bundle_cache_key(&layout, &input).unwrap(), None);
}

#[test]
fn bundle_key_keeps_caching_for_coverage_with_absolute_source_paths() {
    let tmp = tempdir().unwrap();
    let (list_dir, outside) = (tmp.path().join("inputs"), tmp.path().join("outside"));
    fs::create_dir_all(&list_dir).unwrap();
    fs::create_dir_all(&outside).unwrap();
    let src = outside.join("a.ts");
    fs::write(&src, "export const a = 1;").unwrap();
    let src_str = src.to_string_lossy();
    let cov = |n| {
        json!({ src_str.as_ref(): { "path": src_str.as_ref(), "s": { "0": n }, "f": {}, "b": {} } })
            .to_string()
    };
    let (cov_path, manifest) = (
        list_dir.join("coverage-final.json"),
        list_dir.join("archlens-inputs.json"),
    );
    let cov_v1 = cov(1);
    fs::write(&cov_path, &cov_v1).unwrap();
    fs::write(&manifest, json!({ "schemaVersion": 1, "inputs": [{ "kind": "istanbul-coverage", "path": "coverage-final.json", "sha256": sha256_hex(&cov_v1) }] }).to_string()).unwrap();
    let layout = resolve_cache_layout(producer(), None, true, None, None).unwrap();
    let config = json!({});
    let input = BundleKeyInput {
        base_revision: "a",
        head_revision: "b",
        repo_prefix: "",
        base_supplied: true,
        config: &config,
        allow_revision_mismatch: false,
        repo_title: "r",
        inputs_path: Some(&manifest),
        inputs_base_path: None,
    };
    let k1 = bundle_cache_key(&layout, &input)
        .unwrap()
        .expect("cacheable");
    fs::write(&cov_path, cov(2)).unwrap();
    let k2 = bundle_cache_key(&layout, &input)
        .unwrap()
        .expect("cacheable");
    assert_ne!(k1, k2);
}

#[test]
fn bundle_key_distinguishes_missing_slot_when_same_bytes_move_between_refs() {
    let tmp = tempdir().unwrap();
    let sub = tmp.path().join("a");
    fs::create_dir_all(&sub).unwrap();
    let rt_text = r#"{"schemaVersion":1,"cpuProfilePath":"p.cpuprofile","coveragePath":"c.json","bundles":[]}"#;
    let payload = "{}";
    let rt_sha = sha256_hex(rt_text);
    let payload_sha = sha256_hex(payload);
    fs::write(sub.join("rt.json"), rt_text).unwrap();
    fs::write(sub.join("p.cpuprofile"), "{}").unwrap();
    let manifest = tmp.path().join("m.json");
    fs::write(
        &manifest,
        json!({
            "schemaVersion": 1,
            "inputs": [
                { "kind": "runtime", "path": "a/rt.json", "sha256": rt_sha },
                { "kind": "trace-events", "path": "c.json", "sha256": payload_sha }
            ]
        })
        .to_string(),
    )
    .unwrap();
    let layout = resolve_cache_layout(producer(), None, true, None, None).unwrap();
    let config = json!({});
    let input = BundleKeyInput {
        base_revision: "a",
        head_revision: "b",
        repo_prefix: "",
        base_supplied: true,
        config: &config,
        allow_revision_mismatch: false,
        repo_title: "r",
        inputs_path: Some(&manifest),
        inputs_base_path: None,
    };
    fs::write(sub.join("c.json"), payload).unwrap();
    let in_sub = bundle_cache_key(&layout, &input)
        .unwrap()
        .expect("cacheable");
    fs::remove_file(sub.join("c.json")).unwrap();
    fs::write(tmp.path().join("c.json"), payload).unwrap();
    let at_root = bundle_cache_key(&layout, &input)
        .unwrap()
        .expect("cacheable");
    assert_ne!(in_sub, at_root);
}

#[test]
fn bundle_key_includes_repo_prefix_and_explicit_base() {
    let layout = resolve_cache_layout(producer(), None, true, None, None).unwrap();
    let config = json!({});
    let input = BundleKeyInput {
        base_revision: "same",
        head_revision: "same",
        repo_prefix: "",
        base_supplied: false,
        config: &config,
        allow_revision_mismatch: false,
        repo_title: "pkg",
        inputs_path: None,
        inputs_base_path: None,
    };
    let root_key = bundle_cache_key(&layout, &input).unwrap().unwrap();
    let subtree = BundleKeyInput {
        repo_prefix: "pkg/",
        ..input
    };
    assert_ne!(
        bundle_cache_key(&layout, &subtree).unwrap().unwrap(),
        root_key
    );
    let explicit_base = BundleKeyInput {
        base_supplied: true,
        ..input
    };
    assert_ne!(
        bundle_cache_key(&layout, &explicit_base).unwrap().unwrap(),
        root_key
    );
}

#[test]
fn missing_optional_manifest_input_does_not_collide_with_a_directory() {
    use crate::connectors_host::hash_manifest_data_file;

    let tmp = tempdir().unwrap();
    let manifest = tmp.path().join("inputs.json");
    let optional = tmp.path().join("g.json");
    let optional_s = optional.to_str().unwrap();
    assert_eq!(hash_manifest_data_file(optional_s).unwrap(), None);

    let runtime = r#"{"schemaVersion":1,"cpuProfilePath":"p.cpuprofile","bundles":[]}"#;
    fs::write(
        &manifest,
        json!({
            "schemaVersion": 1,
            "inputs": [{
                "kind": "runtime-manifest",
                "path": "g.json",
                "sha256": sha256_hex(runtime)
            }]
        })
        .to_string(),
    )
    .unwrap();
    let layout = resolve_cache_layout(producer(), None, true, None, None).unwrap();
    let config = json!({});
    let input = BundleKeyInput {
        base_revision: "a",
        head_revision: "b",
        repo_prefix: "",
        base_supplied: true,
        config: &config,
        allow_revision_mismatch: false,
        repo_title: "r",
        inputs_path: Some(&manifest),
        inputs_base_path: None,
    };
    assert!(bundle_cache_key(&layout, &input).unwrap().is_some());

    fs::create_dir(&optional).unwrap();
    assert_eq!(
        hash_manifest_data_file(optional_s).unwrap_err().reason,
        "unreadable"
    );
    assert!(bundle_cache_key(&layout, &input).unwrap().is_none());
}
