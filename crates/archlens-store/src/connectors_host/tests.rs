use super::*;

#[test]
fn command_snapshots_keep_read_failures_but_recheck_each_cap_and_hash() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("m.json");
    let path = path.to_str().unwrap();
    with_manifest_reads(|| {
        let missing = read_manifest_file(path, 8, None).unwrap_err();
        assert_eq!(missing.reason, "missing");
        fs::write(path, b"{}").unwrap();
        assert_eq!(read_manifest_file(path, 8, None).unwrap_err(), missing);
    });
    with_manifest_reads(|| {
        let first = read_manifest_file(path, 8, None).unwrap();
        fs::write(path, b"null").unwrap();
        assert_eq!(
            read_manifest_file(path, 1, None).unwrap_err().detail,
            format!("{path} (2 bytes) exceeds 1 byte cap")
        );
        assert_eq!(
            read_manifest_file(path, 8, Some("bad")).unwrap_err().reason,
            "unknown-format"
        );
        assert_eq!(
            read_manifest_file(path, 8, Some(&first.sha256))
                .unwrap()
                .buffer,
            b"{}"
        );
    });
    assert_eq!(read_manifest_file(path, 8, None).unwrap().buffer, b"null");
}

/// A declared hash is checked on the raw bytes, which need not be UTF-8.
#[test]
fn dependency_hashes_stop_at_the_first_file_that_differs() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("p.bin"), [0xff]).unwrap();
    let ff = "a8100ae6aa1940d0b663bb31cd466142ebbdbd5187131b92d93818987832eb89";
    let manifest = dir.path().join("m.json");
    let write = |declared: &str| {
        let json = format!(
            r#"{{"schemaVersion":1,"inputs":[{{"kind":"coverage","path":"p.bin","sha256":"{declared}"}}]}}"#
        );
        fs::write(&manifest, json).unwrap();
        read_manifest_dependency_hashes(manifest.to_str().unwrap(), None)
    };

    let hashed = write(&format!(" {}", ff.to_uppercase())).unwrap();
    assert_eq!(hashed.dependencies[0].sha256, ff);

    let failed = write("00").unwrap_err();
    let file = dir.path().join("p.bin").display().to_string();
    assert_eq!(failed.reason, "unknown-format");
    assert_eq!(
        failed.detail,
        format!("SHA-256 mismatch for {file}: expected 00, got {ff}")
    );
}
