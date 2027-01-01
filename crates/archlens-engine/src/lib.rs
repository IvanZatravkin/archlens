//! @feature unified-query-engine-cross-source-queries
//! Static analysis over immutable captured bytes.

mod glob;
pub mod graph;
pub mod posix_path;
pub mod snapshot;

pub use glob::{glob_regex, source_glob};
pub use graph::limits::location;
pub use snapshot::{
    discover_nested_tsconfigs, glob_match, is_excluded_directory, path_excluded, path_selected,
    resolve_snapshot_tsconfig, sha256_hex, to_engine_snapshot, utf16_cmp,
};
