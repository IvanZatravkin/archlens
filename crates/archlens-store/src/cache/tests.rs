use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use archlens_core::{Analysis, ReviewViewsData, UserConfig};
use archlens_types::Snapshot;
use serde_json::{Value, json};
use tempfile::tempdir;

use super::bundles::{read_cached_bundle, review_entry, write_cached_bundle, write_cached_review};
use super::engine::{
    read_cached_rust_crate_tree, read_cached_store, write_cached_rust_crate_tree,
    write_cached_store,
};
use super::envelope::{AlstEnvelope, decode_alst, encode_alst, envelope};
use super::facts::{read_cached_facts, write_cached_facts};
use super::files::atomic_write_bytes;
use super::history::{
    HistoryCacheStats, history_entry, read_history_analysis, write_history_analysis,
};
use super::layout::{
    ALST_MAGIC, CacheLayout, CacheRunStats, MAX_STORE_UNCOMPRESSED_BYTES, ProducerIdentity,
    assert_cache_outside_roots, resolve_cache_layout,
};
use super::prune::prune_cache;
use super::summary::format_cache_summary;

fn producer() -> ProducerIdentity {
    ProducerIdentity::from_source_hash("test-source", "test-tsrs")
}

mod keys;

#[test]
fn a_history_entry_that_cannot_be_used_is_invalid_and_a_miss() {
    let tmp = tempdir().unwrap();
    let mut layout = resolve_cache_layout(producer(), Some(tmp.path()), false, None, None).unwrap();
    let snapshot = Snapshot {
        label: "c1".into(),
        ..Default::default()
    };
    let config = UserConfig::default();
    let analysis: Analysis = serde_json::from_value(json!({
        "label": "other", "diagnostics": [], "scope": "repository", "inventory": [],
        "metrics": {"files": 0, "nodes": 0, "edges": 0, "calls": 0, "resolvedCalls": 0},
        "nodes": [], "edges": [], "files": [], "unknowns": [],
    }))
    .unwrap();
    let mut run = CacheRunStats::default();
    let read = |layout: &CacheLayout| {
        let mut stats = HistoryCacheStats::default();
        let mut run = CacheRunStats::default();
        let found = read_history_analysis(layout, &snapshot, &config, &mut stats, &mut run);
        let HistoryCacheStats {
            hits,
            misses,
            invalid,
        } = stats;
        (found.map(|a| a.label), [hits, misses, invalid])
    };

    assert_eq!(read(&layout), (None, [0, 1, 0]));
    write_history_analysis(&layout, &snapshot, &config, &analysis, &mut run).unwrap();
    assert_eq!(read(&layout), (Some("c1".into()), [1, 0, 0]));

    layout.producer.full_sha256[0] ^= 0xff;
    assert_eq!(read(&layout), (None, [0, 1, 1]));
    layout.producer.full_sha256[0] ^= 0xff;

    let path = history_entry(&layout, &snapshot, &config).unwrap();
    let moved = tmp.path().join("moved");
    fs::rename(&path, &moved).unwrap();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&moved, &path).unwrap();
        assert_eq!(read(&layout), (None, [0, 1, 1]));
        fs::remove_file(&moved).unwrap();
        assert_eq!(read(&layout), (None, [0, 1, 0]));
        fs::remove_file(&path).unwrap();
    }
    fs::write(&path, b"not an entry").unwrap();
    assert_eq!(read(&layout), (None, [0, 1, 1]));
}

#[test]
fn the_envelope_is_written_as_postcard_writes_it() {
    // lengths on both sides of the varint's one, two and three bytes
    for length in [0, 125, 126, 16_381, 16_382] {
        let value = "x".repeat(length);
        let (buffer, start) = envelope(&value).unwrap();
        let written = postcard::to_stdvec(&AlstEnvelope {
            version: 1,
            payload: serde_json::to_vec(&value).unwrap(),
        });
        assert_eq!(buffer[start..], written.unwrap()[..], "{length}");
    }
}

#[test]
fn alst_roundtrip_zipbomb_guard_and_producer_isolation() {
    let p1 = producer();
    let data = vec!["hello".to_string(), "world".to_string()];
    let encoded = encode_alst(&data, &p1).unwrap();
    assert_eq!(&encoded[..6], ALST_MAGIC);
    let decoded: Vec<String> = decode_alst(&encoded, &p1).unwrap();
    assert_eq!(decoded, data);

    // Producer mismatch fails closed
    let mut p2 = p1.clone();
    p2.full_sha256[0] ^= 0xff;
    assert!(decode_alst::<Vec<String>>(&encoded, &p2).is_err());

    // Zip-bomb header fails closed
    let mut bomb = encoded.clone();
    bomb[38..46].copy_from_slice(&((MAX_STORE_UNCOMPRESSED_BYTES as u64) + 1).to_le_bytes());
    assert!(decode_alst::<Vec<String>>(&bomb, &p1).is_err());
}

#[test]
fn rust_cache_validates_extra_path_states_and_pruner_handles_legacy() {
    let tmp = tempdir().unwrap();
    let cache_dir = tmp.path().join("cache");
    let repo_dir = tmp.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();

    // Outside-root check rejects cache inside analysed repo
    assert!(
        assert_cache_outside_roots(&repo_dir.join("sub"), std::slice::from_ref(&repo_dir)).is_err()
    );
    let layout =
        resolve_cache_layout(producer(), Some(&cache_dir), false, Some(&repo_dir), None).unwrap();

    let files = BTreeMap::from([
        (
            "Cargo.toml".to_string(),
            "[package]\nname = \"a\"\nversion = \"0.1.0\"\n".to_string(),
        ),
        ("src/lib.rs".to_string(), "pub fn x() {}\n".to_string()),
    ]);
    let inv1 = vec!["Cargo.toml".to_string(), "src/lib.rs".to_string()];
    let tree = archlens_lang_rust::rust::collect_rust_crate_tree(&files, &inv1, None).unwrap();
    let mut stats = CacheRunStats::default();
    write_cached_rust_crate_tree(
        &layout,
        &files,
        &inv1,
        &tree,
        &["src/extra.inc".to_string()],
        Some(&mut stats),
    )
    .unwrap();
    assert_eq!(stats.store_writes, 1);

    // Cache hits when non-.rs probed path remains absent
    let hit = read_cached_rust_crate_tree(&layout, &files, &inv1, Some(&mut stats));
    assert!(hit.is_some());
    assert_eq!(stats.store_hits, 1);

    // Non-.rs probed path moving from absent -> uncaptured invalidates cache
    let inv2 = vec![
        "Cargo.toml".to_string(),
        "src/lib.rs".to_string(),
        "src/extra.inc".to_string(),
    ];
    let miss = read_cached_rust_crate_tree(&layout, &files, &inv2, Some(&mut stats));
    assert!(miss.is_none());
    assert_eq!(stats.store_misses, 1);

    // Legacy `.json` store is immediately deleted by pruner; old `.v8.gz` ages out by LRU
    let edir = layout.engine_dir.as_ref().unwrap();
    let legacy = edir.join("old.json");
    let v8 = edir.join("old.v8.gz");
    fs::write(&legacy, "{}").unwrap();
    fs::write(&v8, vec![0u8; 4096]).unwrap();
    let pruned = prune_cache(&layout, Some(1024), Some(8), Some(&stats)).unwrap();
    assert!(!legacy.exists());
    assert!(!v8.exists());
    assert!(pruned.pruned_stores >= 2);
}

#[test]
fn a_cache_inside_the_analysed_repository_moves_out_of_it() {
    let tmp = tempdir().unwrap();
    let repo = tmp.path().canonicalize().unwrap();
    let layout = resolve_cache_layout(
        producer(),
        Some(&repo.join("cache")),
        false,
        Some(&repo),
        None,
    )
    .unwrap();
    let root = layout.cache_root.unwrap();
    assert!(!root.starts_with(&repo));
    assert_eq!(
        layout.warning.unwrap(),
        format!(
            "Cache directory {} is inside analysed root; using {} instead.",
            repo.join("cache").display(),
            root.display()
        )
    );
    let blank = resolve_cache_layout(producer(), Some(Path::new("")), false, Some(&repo), None);
    assert_eq!(
        blank.unwrap_err().to_string(),
        "--cache requires a non-empty directory path."
    );
}

#[test]
fn a_review_entry_that_is_a_file_is_replaced_and_a_file_left_behind_is_pruned() {
    let tmp = tempdir().unwrap();
    let layout = resolve_cache_layout(producer(), Some(tmp.path()), false, None, None).unwrap();
    let case: Value = serde_json::from_str(include_str!("../review_writer_case.json")).unwrap();
    let mut data: ReviewViewsData = serde_json::from_value(case["data"].clone()).unwrap();
    let key = "a".repeat(64);
    let entry = review_entry(&layout, &key).unwrap();
    fs::create_dir_all(entry.parent().unwrap()).unwrap();
    fs::write(&entry, "damaged").unwrap();
    write_cached_review(&layout, &key, &mut data, None).unwrap();
    assert!(entry.is_dir());
    assert_eq!(fs::read_dir(entry.parent().unwrap()).unwrap().count(), 1);

    // What an earlier run left behind when it could not remove the file it had moved aside.
    let left = entry.with_file_name(".tmp-old-999999999-0");
    fs::write(&left, "damaged").unwrap();
    prune_cache(&layout, None, None, None).unwrap();
    assert!(!left.exists() && entry.is_dir());
}

#[test]
fn report_bundles_have_their_own_kind_and_share_the_prune_limit() {
    let tmp = tempdir().unwrap();
    let layout = resolve_cache_layout(
        producer(),
        Some(&tmp.path().join("cache")),
        false,
        Some(&tmp.path().join("repo")),
        None,
    )
    .unwrap();
    let root = layout.cache_root.clone().unwrap();
    let key = "a".repeat(64);
    let mut stats = CacheRunStats::default();
    assert!(write_cached_facts(&layout, &key, "facts", Some(&mut stats)).unwrap());
    assert_eq!(stats.bundle_writes, 1);
    assert!(
        root.join("report-bundles")
            .join(&layout.content_id)
            .join(&key)
            .is_dir()
    );
    assert_eq!(
        read_cached_facts(&layout, &key, None).as_deref(),
        Some("facts")
    );
    assert!(!write_cached_facts(&layout, "../escape", "facts", None).unwrap());

    let review = root.join("review-bundles/other/entry");
    fs::create_dir_all(&review).unwrap();
    assert_eq!(
        format_cache_summary(&layout, &CacheRunStats::default()),
        format!("Cache: {} (0 stores, 2 bundles, 0.0 MB)", root.display())
    );
    let pruned = prune_cache(&layout, None, Some(0), None).unwrap();
    assert_eq!(pruned.pruned_bundles, 2);
    assert!(!review.exists());
    assert!(read_cached_facts(&layout, &key, None).is_none());
}

mod prune;

#[cfg(unix)]
#[test]
fn cached_reads_reject_symlinks() {
    let tmp = tempdir().unwrap();
    let layout = resolve_cache_layout(
        producer(),
        Some(&tmp.path().join("cache")),
        false,
        None,
        None,
    )
    .unwrap();
    write_cached_store(&layout, "s1", &vec!["ok".to_string()], None).unwrap();
    let store_path = layout.engine_dir.as_ref().unwrap().join("s1.alst.zst");
    let moved_store = tmp.path().join("moved.alst.zst");
    fs::rename(&store_path, &moved_store).unwrap();
    std::os::unix::fs::symlink(&moved_store, &store_path).unwrap();
    assert!(read_cached_store::<Vec<String>>(&layout, "s1", None).is_none());

    let case: Value = serde_json::from_str(include_str!("../review_writer_case.json")).unwrap();
    let data: ReviewViewsData = serde_json::from_value(case["data"].clone()).unwrap();
    let key = "c".repeat(64);
    write_cached_bundle(&layout, &key, &data, None).unwrap();
    let bundle_path = layout
        .bundle_dir
        .as_ref()
        .unwrap()
        .join(&key)
        .join("bundle.alst.zst");
    let moved_bundle = tmp.path().join("moved-bundle.alst.zst");
    fs::rename(&bundle_path, &moved_bundle).unwrap();
    std::os::unix::fs::symlink(&moved_bundle, &bundle_path).unwrap();
    assert!(read_cached_bundle(&layout, &key, None).is_none());
}

#[cfg(unix)]
#[test]
fn linked_engine_store_skips_reads_and_writes() {
    let tmp = tempdir().unwrap();
    let cache = tmp.path().join("cache");
    let outside = tmp.path().join("outside");
    fs::create_dir_all(&cache).unwrap();
    fs::create_dir_all(&outside).unwrap();
    std::os::unix::fs::symlink(&outside, cache.join("engine-store")).unwrap();

    let layout = resolve_cache_layout(producer(), Some(&cache), false, None, None).unwrap();
    assert!(
        layout.warning.is_some(),
        "expected warning for linked engine-store"
    );
    assert!(layout.engine_dir.is_none());
    write_cached_store(&layout, "s1", &vec!["ok".to_string()], None).unwrap();
    assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
    assert!(read_cached_store::<Vec<String>>(&layout, "s1", None).is_none());
}

#[test]
fn atomic_write_cleans_temp_file_when_rename_fails() {
    let tmp = tempdir().unwrap();
    let dest_dir = tmp.path().join("occupied");
    fs::create_dir(&dest_dir).unwrap();
    assert!(atomic_write_bytes(Some(tmp.path()), &dest_dir, b"data").is_err());
    assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 1);
}
