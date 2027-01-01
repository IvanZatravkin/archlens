//! Read-only Git object capture and directory snapshot capture.
//! Mirrors `src/core/snapshots.ts` and `src/review/snapshot.ts`.
//! Never checks out files, never runs Git hooks, never fetches remote objects.

mod directory;
mod entries;
mod process;
mod revisions;
mod snapshots;
#[cfg(all(test, unix))]
mod tests;

use std::collections::BTreeMap;

use archlens_types::Snapshot;
use thiserror::Error;

// @topic git-revision-capture
#[derive(Debug, Error)]
pub enum GitCaptureError {
    #[error("{0}")]
    Invalid(String),
    #[error("{0}")]
    Git(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

// @topic git-revision-capture
/// Read-only capture pair for `--repo` (`base` optional; `head` defaults to `HEAD`).
pub struct CapturedPair {
    pub base: Snapshot,
    pub head: Snapshot,
    pub renames: BTreeMap<String, String>,
}

pub use self::directory::{
    capture_git_revisions, git_prefix, read_directory, read_review_directory,
};
pub use self::entries::{DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_FILES, DEFAULT_MAX_TOTAL_BYTES};
pub use self::process::{READONLY_GIT_FLAGS, run_readonly_git};
pub use self::revisions::{
    git_top_level, is_ancestor, merge_base, renamed_paths, resolve_revision,
};
pub use self::snapshots::{read_git, read_review_git};
