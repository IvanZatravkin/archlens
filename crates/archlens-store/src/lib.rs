//! Host-boundary store crate owning all filesystem I/O and read-only `git` object capture,
//! `al-store/1` (`.alst.zst`) binary disk cache with LRU pruning, folder-tree review storage,
//! and 64 MiB capped inert-file connector readers.
//! Zero `tsrs_*` dependencies.
//! @feature native-rust-engine-port

pub mod cache;
pub mod connectors_host;
pub mod git;
pub mod git_history;
pub mod local_inputs;
pub mod manifest;
pub mod review_index;
pub mod review_page;
pub mod review_store;
pub mod review_writer;

pub use cache::{
    ALST_FORMAT_VERSION, ALST_MAGIC, CacheError, CacheLayout, CacheRunStats, CachedRustCrateTree,
    DEFAULT_MAX_BUNDLE_ENTRIES, DEFAULT_MAX_ENGINE_BYTES, HistoryCacheStats,
    MAX_STORE_UNCOMPRESSED_BYTES, ProducerIdentity, PruneStats, assert_cache_outside_roots,
    check_cache_subdir, collect_rust_extra_path_states, decode_alst, encode_alst, prune_cache,
    read_cached_bundle, read_cached_facts, read_cached_review, read_cached_rust_crate_tree,
    read_cached_store, read_history_analysis, resolve_cache_layout, resolve_cache_root,
    rust_crate_tree_cache_key, ts_store_cache_key, write_cached_bundle, write_cached_facts,
    write_cached_review, write_cached_rust_crate_tree, write_cached_store, write_history_analysis,
};
pub use connectors_host::{
    ManifestDependencyFailure, ManifestDependencyHash, ManifestDependencyHashes, SafeRead,
    SafeReadFailure, read_file_capped, read_manifest_dependency_hashes,
};
pub use git::{
    CapturedPair, DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_FILES, DEFAULT_MAX_TOTAL_BYTES,
    GitCaptureError, READONLY_GIT_FLAGS, capture_git_revisions, is_ancestor, merge_base,
    read_directory, read_git, read_review_directory, read_review_git, renamed_paths,
    resolve_revision, run_readonly_git,
};
pub use manifest::{
    LoadedInputsBundle, TestMappingPayload, accepted_history_warnings,
    check_manifest_inputs_inside_folder, load_inputs_from_manifest,
};
pub use review_store::{ReviewStoreError, StoredReview, read_review_report, read_review_value};
