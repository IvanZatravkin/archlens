use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::PathBuf;

use super::super::containment::{real_dirs_under_cache, remove_if_inside_cache};
use super::super::layout::{CacheRunStats, resolve_cache_layout};
use super::super::prune::{evict, prune_cache};
use super::producer;
use tempfile::tempdir;

#[cfg(unix)]
#[test]
fn prune_never_follows_symlinks_and_cleans_bundle_orphan_temps() {
    let tmp = tempdir().unwrap();
    let (cache, outside) = (tmp.path().join("cache"), tmp.path().join("outside"));
    fs::create_dir_all(outside.join("bundle-sub")).unwrap();
    fs::create_dir_all(cache.join("engine-store/real-cid")).unwrap();
    fs::create_dir_all(cache.join("report-bundles/real-cid")).unwrap();
    let (keep_json, keep_store, keep_bundle) = (
        outside.join("keep.json"),
        outside.join("keep.alst.zst"),
        outside.join("bundle-sub/data"),
    );
    for (p, b) in [
        (&keep_json, "{}"),
        (&keep_store, "keep"),
        (&keep_bundle, "keep"),
    ] {
        fs::write(p, b).unwrap();
    }
    std::os::unix::fs::symlink(&outside, cache.join("engine-store/linked-cid")).unwrap();
    std::os::unix::fs::symlink(&keep_json, cache.join("engine-store/real-cid/link.json")).unwrap();
    std::os::unix::fs::symlink(&outside, cache.join("report-bundles/linked-cid")).unwrap();
    let bundle_dir = cache.join("report-bundles/real-cid").join("b".repeat(64));
    fs::create_dir_all(&bundle_dir).unwrap();
    let orphan = bundle_dir.join(".bundle.alst.zst.999999999.1.tmp");
    let orphan_link = bundle_dir.join(".bundle.alst.zst.999999999.2.tmp");
    let live = bundle_dir.join(format!(".bundle.alst.zst.{}.1.tmp", std::process::id()));
    fs::write(&orphan, vec![0u8; 4096]).unwrap();
    std::os::unix::fs::symlink(&keep_json, &orphan_link).unwrap();
    fs::write(&live, vec![0u8; 4096]).unwrap();

    let mut stats = CacheRunStats::default();
    stats.active_bundle_dirs.insert(bundle_dir);
    let layout = resolve_cache_layout(producer(), Some(&cache), false, None, None).unwrap();
    let pruned = prune_cache(&layout, Some(0), Some(0), Some(&stats)).unwrap();
    assert!(keep_json.exists() && keep_store.exists() && keep_bundle.exists());
    assert!(!orphan.exists() && orphan_link.symlink_metadata().is_ok() && live.exists());
    assert_eq!(pruned.total_bytes, 4096);
    assert!(pruned.pruned_temp_entries >= 1);

    // Linked kind folders (engine-store, report-bundles, review-bundles) are skipped intact.
    let linked_kinds = tmp.path().join("linked-kinds");
    fs::create_dir_all(&linked_kinds).unwrap();
    let mut kind_targets = Vec::new();
    for kind in ["engine-store", "report-bundles", "review-bundles"] {
        let target = tmp.path().join(format!("target-{kind}"));
        fs::create_dir_all(target.join("cid/entry")).unwrap();
        let (marker, entry_file) = (target.join("cid/keep.json"), target.join("cid/entry/data"));
        fs::write(&marker, "{}").unwrap();
        fs::write(&entry_file, "keep").unwrap();
        std::os::unix::fs::symlink(&target, linked_kinds.join(kind)).unwrap();
        kind_targets.push((marker, entry_file));
    }
    let linked_layout =
        resolve_cache_layout(producer(), Some(&linked_kinds), false, None, None).unwrap();
    prune_cache(&linked_layout, Some(0), Some(0), None).unwrap();
    for (marker, entry_file) in kind_targets {
        assert!(
            marker.exists() && entry_file.exists(),
            "{}",
            marker.display()
        );
    }

    // A linked cache root stays allowed; a parent swapped for a link below it is refused.
    let (real_root, root_link) = (tmp.path().join("real-root"), tmp.path().join("root-link"));
    fs::create_dir_all(real_root.join("engine-store/cid")).unwrap();
    let stale = real_root.join("engine-store/cid/stale.json");
    fs::write(&stale, "{}").unwrap();
    std::os::unix::fs::symlink(&real_root, &root_link).unwrap();
    assert!(real_dirs_under_cache(
        &root_link,
        &root_link.join("engine-store/cid")
    ));
    let root_layout =
        resolve_cache_layout(producer(), Some(&root_link), false, None, None).unwrap();
    prune_cache(&root_layout, Some(0), Some(0), None).unwrap();
    assert!(!stale.exists());

    let swapped = tmp.path().join("swapped-target");
    fs::create_dir_all(&swapped).unwrap();
    let victim = swapped.join("victim.json");
    fs::write(&victim, "{}").unwrap();
    std::os::unix::fs::symlink(&swapped, real_root.join("engine-store/swapped")).unwrap();
    prune_cache(&root_layout, Some(0), Some(0), None).unwrap();
    assert!(!real_dirs_under_cache(
        &root_link,
        &root_link.join("engine-store/swapped")
    ));
    assert!(
        remove_if_inside_cache(
            &root_link,
            &root_link.join("engine-store/swapped/victim.json"),
            false
        )
        .is_err()
    );
    assert!(victim.exists());
}

#[test]
fn evict_counts_entries_that_fail_to_delete_and_records_the_error() {
    let mut first_error = None;
    let entries = vec![(PathBuf::from("/stuck.alst.zst"), 123, 10)];
    let (count, bytes, removed) = evict(
        entries,
        &HashSet::new(),
        |_, _, _| false,
        |_| Err(std::io::Error::new(ErrorKind::PermissionDenied, "denied")),
        "unlink",
        &mut first_error,
    );
    assert_eq!((count, bytes, removed), (1, 123, 0));
    let err = first_error.expect("non-ENOENT error recorded").to_string();
    assert!(err.contains("EACCES"), "{err}");

    let mut enoent_error = None;
    let (count, bytes, removed) = evict(
        vec![(PathBuf::from("/gone.alst.zst"), 123, 10)],
        &HashSet::new(),
        |_, _, _| false,
        |_| Err(std::io::Error::new(ErrorKind::NotFound, "gone")),
        "unlink",
        &mut enoent_error,
    );
    assert_eq!((count, bytes, removed), (0, 0, 0));
    assert!(enoent_error.is_none());
}

#[cfg(unix)]
#[test]
fn unreadable_cache_folders_report_error() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = tempdir().unwrap();
    let cache = tmp.path().join("cache");
    let unreadable = cache.join("engine-store/locked-cid");
    fs::create_dir_all(&unreadable).unwrap();
    let layout = resolve_cache_layout(producer(), Some(&cache), false, None, None).unwrap();
    fs::set_permissions(&unreadable, fs::Permissions::from_mode(0o000)).unwrap();
    let result = prune_cache(&layout, Some(0), Some(0), None);
    // Restore permissions before asserting so tempdir cleanup succeeds.
    fs::set_permissions(&unreadable, fs::Permissions::from_mode(0o755)).unwrap();
    let err = result
        .expect_err("unreadable folder should report an error")
        .to_string();
    assert!(
        err.contains("EACCES") && err.contains("locked-cid"),
        "{err}"
    );

    let unreadable_kind = cache.join("review-bundles");
    fs::create_dir_all(&unreadable_kind).unwrap();
    fs::set_permissions(&unreadable_kind, fs::Permissions::from_mode(0o000)).unwrap();
    let result = prune_cache(&layout, Some(0), Some(0), None);
    fs::set_permissions(&unreadable_kind, fs::Permissions::from_mode(0o755)).unwrap();
    let err = result
        .expect_err("unreadable kind folder should report an error")
        .to_string();
    assert!(
        err.contains("EACCES") || err.contains("review-bundles"),
        "{err}"
    );
}
