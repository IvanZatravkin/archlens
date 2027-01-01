use std::fs::{self, FileTimes};
use std::path::Path;
use std::time::UNIX_EPOCH;

use archlens_build_id as source_hash;
use archlens_store::ProducerIdentity;
use tempfile::tempdir;

fn workspace(at: &Path, source: &str) {
    for (file, text) in [
        ("Cargo.toml", "[workspace]\n"),
        ("Cargo.lock", "version = 4\n"),
        ("crates/a/src/lib.rs", source),
        ("crates/a/src/table.json", "{}"),
        ("src/pictures/LiberationSans-Regular.ttf", "font"),
    ] {
        let path = at.join(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }
}

#[test]
fn producer_identity_follows_source_content_only() {
    let tmp = tempdir().unwrap();
    let (one, two) = (tmp.path().join("one"), tmp.path().join("deeper/two"));
    workspace(&one, "fn a() {}\n");
    workspace(&two, "fn a() {}\n");
    fs::set_times(
        two.join("crates/a/src/lib.rs"),
        FileTimes::new().set_modified(UNIX_EPOCH),
    )
    .unwrap();
    // Build output inside a crate is not a source.
    fs::create_dir_all(two.join("crates/a/target")).unwrap();
    fs::write(two.join("crates/a/target/out"), "x").unwrap();
    let id = |root: &Path| {
        ProducerIdentity::from_source_hash(
            &source_hash::source_hash(root).unwrap(),
            &archlens_tsrs::producer_identity(),
        )
        .content_id
    };
    let original = id(&one);
    assert_eq!(id(&two), original);
    for changed in [
        "crates/a/src/lib.rs",
        "crates/a/src/table.json",
        "Cargo.lock",
    ] {
        let path = two.join(changed);
        let before = fs::read(&path).unwrap();
        let mut after = before.clone();
        after[0] ^= 1;
        fs::write(&path, after).unwrap();
        assert_ne!(id(&two), original, "{changed}");
        fs::write(&path, before).unwrap();
    }
}

#[test]
fn every_file_compiled_in_from_outside_crates_is_hashed() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .unwrap();
    let mut pending = vec![root.join("crates")];
    let mut outside = Vec::new();
    while let Some(path) = pending.pop() {
        if path.is_dir() {
            pending.extend(
                fs::read_dir(&path)
                    .unwrap()
                    .map(|entry| entry.unwrap().path()),
            );
            continue;
        }
        // Test modules may read recorded cases; only what a binary is built from counts.
        let text = fs::read_to_string(&path).unwrap_or_default();
        let code = text.split("#[cfg(test)]").next().unwrap();
        for marker in ["include_str!(\"..", "include_bytes!(\".."] {
            for rest in code.split(marker).skip(1) {
                let relative = format!("..{}", rest.split('"').next().unwrap());
                let target = path
                    .parent()
                    .unwrap()
                    .join(relative)
                    .canonicalize()
                    .unwrap();
                let target = target.strip_prefix(&root).unwrap().to_path_buf();
                if !target.starts_with("crates") {
                    outside.push(target);
                }
            }
        }
    }
    assert!(!outside.is_empty());
    for target in outside {
        assert!(
            source_hash::HASHED_PATHS
                .iter()
                .any(|p| target.starts_with(p)),
            "{} is compiled in but not hashed",
            target.display()
        );
    }
}
