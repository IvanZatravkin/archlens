mod depth;
mod opening;

pub(crate) use depth::check_syntax_depth;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, OnceLock};

use sha2::{Digest, Sha256};
use thiserror::Error;
use tsrs_ast::SourceFile;
use tsrs_compiler::{Program, ProgramRegions, free_unshared_program};
use tsrs_core::arena::Region;
use tsrs_core::{Context, P};

use crate::resolver::CapturedResolutionContext;
use crate::session::TsSession;
use crate::ts7_libs::{TS7_LIB_FILES, TS7_LIB_VERSION};
use crate::utf16::Utf16Index;
use archlens_types::ts::{ResolutionLimit, TsProgramInput};

pub const TSRS_VERSION: &str = "7.1.0";

/// Stack size for threads running `tsrs` parsing, checking, and extraction.
/// Linux commits stack pages lazily, so normal analyses pay no extra RSS while deep valid ASTs
/// get wide headroom above the 8 MiB default stack.
pub const TS_WORKER_STACK_BYTES: usize = 64 * 1024 * 1024;

thread_local! {
    static ON_TS_STACK: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

// @topic ts-compiler-adapter
/// Runs `f` on a scoped worker thread with [`TS_WORKER_STACK_BYTES`] stack. If the current
/// thread already entered `with_ts_stack`, runs `f` directly without spawning another thread.
pub fn with_ts_stack<R: Send>(f: impl FnOnce() -> R + Send) -> R {
    if ON_TS_STACK.get() {
        return f();
    }
    std::thread::scope(|scope| {
        std::thread::Builder::new()
            .name("archlens-ts".to_string())
            .stack_size(TS_WORKER_STACK_BYTES)
            .spawn_scoped(scope, || {
                ON_TS_STACK.set(true);
                f()
            })
            .expect("spawn ts worker thread")
            .join()
            .unwrap_or_else(|payload| std::panic::resume_unwind(payload))
    })
}

// @topic ts-compiler-adapter
#[derive(Debug, Error)]
pub enum TsProgramError {
    #[error("{0}")]
    InvalidConfig(String),
}

// @topic [ts-compiler-adapter, sha256-hashing]
/// Deterministic SHA-256 of all embedded TypeScript 7.1.2 `lib.*.d.ts` files.
pub fn bundled_libs_sha256() -> &'static str {
    static DIGEST: OnceLock<String> = OnceLock::new();
    DIGEST.get_or_init(|| {
        let mut hasher = Sha256::new();
        for (name, content) in TS7_LIB_FILES {
            hasher.update(name.as_bytes());
            hasher.update([0u8]);
            hasher.update(content.as_bytes());
            hasher.update([0u8]);
        }
        let bytes = hasher.finalize();
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    })
}

// @topic ts-compiler-adapter
/// Stable producer identity combining `tsrs` version and embedded TS7 lib version/digest.
pub fn producer_identity() -> String {
    format!(
        "tsrs/{TSRS_VERSION}:libs-ts7-{TS7_LIB_VERSION}-{}",
        &bundled_libs_sha256()[..16]
    )
}

// @topic ts-compiler-adapter
/// Owned, non-`Clone` RAII guard over an unshared `tsrs_compiler::Program`.
///
/// Guarantees:
/// - Always constructs an unshared program via `new_program` and never calls `update_program`.
/// - Exposes the compiler checker only inside `with_session`, so no arena pointers or checker
///   handles can escape the borrow.
/// - Calls `free_unshared_program` on `Drop` after all checker handles have been dropped.
pub struct TsProgram {
    raw: &'static Program,
    abs_paths: Arc<HashSet<String>>,
    resolution: Arc<CapturedResolutionContext>,
    configured_files: Vec<String>,
    config_diagnostics: Vec<String>,
    config_error: Option<String>,
    base_url_compatibility: Option<String>,
    syntactic_diagnostics: Vec<String>,
    syntactic_diagnostic_files: Vec<String>,
    /// Pre-indexed UTF-16 tables for all user source files (built lazily for libs).
    utf16_by_path: HashMap<String, Utf16Index>,
    user_sources: Vec<P<SourceFile>>,
    user_source_by_rel: HashMap<String, P<SourceFile>>,
    /// Reclaimable arena regions for file-loader and config allocations, dropped after `free_unshared_program`.
    loader_regions: Option<Arc<ProgramRegions>>,
    config_region: Option<Region>,
}

// `TsProgram` intentionally does NOT implement `Clone` or `Copy`.

impl TsProgram {
    pub fn open(input: &TsProgramInput) -> Result<Self, TsProgramError> {
        depth::check_input_syntax(input)?;
        opening::open(input)
    }

    pub fn configured_files(&self) -> &[String] {
        &self.configured_files
    }

    pub fn config_error(&self) -> Option<&str> {
        self.config_error.as_deref()
    }

    pub fn base_url_compatibility(&self) -> Option<&str> {
        self.base_url_compatibility.as_deref()
    }

    pub fn syntactic_diagnostic_files(&self) -> &[String] {
        &self.syntactic_diagnostic_files
    }

    pub fn all_diagnostics(&self) -> Vec<String> {
        let mut out = self.config_diagnostics.clone();
        out.extend(self.syntactic_diagnostics.iter().cloned());
        out
    }

    pub fn resolution_limits(&self) -> Vec<ResolutionLimit> {
        self.resolution.cloned_limits()
    }

    pub fn user_file_count(&self) -> usize {
        self.user_sources.len()
    }

    /// Borrow a scoped read-only `TsSession` backed by one shared checker for this program.
    /// Checker handles are always dropped before `with_session` returns.
    pub fn with_session<R>(&self, f: impl FnOnce(&mut TsSession<'_>) -> R) -> R {
        // Enter the program's reclaimable region as the outer scope so CheckerPool init and
        // any `escape_scratch` allocations (e.g. lazy SourceFile maps) stay inside this program's
        // region and are reclaimed on Drop instead of falling through to the thread leak arena.
        let _outer_scope = self.config_region.as_ref().map(Region::enter);
        let ctx = Context::default();
        let checker = self.raw.get_type_checker(&ctx);
        let mut session = TsSession::new(
            self.raw,
            checker,
            &self.abs_paths,
            &self.resolution,
            &self.user_sources,
            &self.user_source_by_rel,
            &self.utf16_by_path,
        );
        let result = f(&mut session);
        drop(session);
        result
    }
}

impl Drop for TsProgram {
    fn drop(&mut self) {
        self.user_sources.clear();
        self.user_source_by_rel.clear();
        // SAFETY: `self.raw` was created exclusively via `new_program` (never `update_program`),
        // `TsProgram` is not `Clone`, and every `TsSession` borrow (and its `CheckerHandle`) has
        // already ended before `Drop::drop` runs.
        unsafe {
            free_unshared_program(self.raw);
        }
        // Release loader and config arena regions strictly AFTER `free_unshared_program` completes.
        self.loader_regions.take();
        self.config_region.take();
        tsrs_core::arena::trim_own_arena_tail();
    }
}

// @topic ts-compiler-adapter
/// Convenience helper for simple in-memory captures (used in tests and single-project tools).
pub fn open_from_files(
    files: BTreeMap<String, String>,
    tsconfig: Option<String>,
) -> Result<TsProgram, TsProgramError> {
    TsProgram::open(&TsProgramInput {
        files,
        tsconfig,
        review: true,
        ..TsProgramInput::default()
    })
}
