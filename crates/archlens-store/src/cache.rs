mod bundles;
mod containment;
mod engine;
mod envelope;
mod facts;
mod files;
mod history;
mod keys;
mod layout;
mod prune;
mod summary;
#[cfg(test)]
mod tests;

pub use self::bundles::{
    read_cached_bundle, read_cached_review, touch_cached_bundle, write_cached_bundle,
    write_cached_review,
};
pub use self::engine::{
    CachedRustCrateTree, collect_rust_extra_path_states, path_state_in_snapshot,
    read_cached_rust_crate_tree, read_cached_store, rust_crate_tree_cache_key, ts_store_cache_key,
    write_cached_rust_crate_tree, write_cached_store,
};
pub use self::envelope::{decode_alst, encode_alst};
pub use self::facts::{read_cached_facts, write_cached_facts};
pub use self::history::{HistoryCacheStats, read_history_analysis, write_history_analysis};
pub use self::keys::{BundleKeyInput, bundle_cache_key};
pub use self::layout::{
    ALST_FORMAT_VERSION, ALST_MAGIC, CacheError, CacheLayout, CacheRunStats,
    DEFAULT_MAX_BUNDLE_ENTRIES, DEFAULT_MAX_ENGINE_BYTES, MAX_FACTS_CACHE_BYTES,
    MAX_STORE_UNCOMPRESSED_BYTES, ProducerIdentity, PruneStats, assert_cache_outside_roots,
    check_cache_subdir, collect_analysed_target_roots, resolve_cache_layout, resolve_cache_root,
};
pub use self::prune::prune_cache;
pub use self::summary::format_cache_summary;
