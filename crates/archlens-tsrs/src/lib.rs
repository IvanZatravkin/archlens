//! @feature native-rust-engine-port
//! Isolated adapter crate wrapping `tsrs_*` (=7.1.0).
//!
//! No other crate in the ArchLens workspace may depend on any `tsrs_*` crate.
//! All positions leave this crate as UTF-16 code-unit offsets and 1-based line/column values.

mod comments;
mod config;
mod program;
mod resolver;
mod scanner;
mod session;
mod ts7_libs;
pub mod utf16;

pub use comments::{RawTsComment, extract_ts_comments};
pub use program::{
    TS_WORKER_STACK_BYTES, TSRS_VERSION, TsProgram, TsProgramError, bundled_libs_sha256,
    open_from_files, producer_identity, with_ts_stack,
};
pub use resolver::{is_node_builtin, is_outside_package_target};
pub use scanner::compact_empty_tuples;
pub use session::{Ast, Read, Symbols, TsSession, Types};
pub use ts7_libs::{TS7_LIB_VERSION, TS7_LIB_VIRTUAL_DIR, TS7_LIB_VIRTUAL_PREFIX, is_ts7_lib_path};

#[cfg(test)]
mod tests;
