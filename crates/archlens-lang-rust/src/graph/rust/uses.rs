//! arch-engine `rust/{use-tree,uses,use-resolution,call-paths,call-resolution}`: `use` leaves and
//! call sites of every module, resolved through the module tree. Calls are syntactic: anything
//! unproven stays unresolved, ambiguous or dispatch.

mod calls;
mod collect;
mod resolve;
mod sites;
mod targets;
mod trees;

use super::syntax::Span;

/// One `use` leaf and what it resolved to.
pub(super) struct UseSite {
    pub file: String,
    pub span: Span,
    pub declaration: (u32, u32),
    pub in_cfg_test: bool,
    pub re_export: bool,
    pub alias: Option<String>,
    pub raw_path: String,
    pub specifier: String,
    /// `local`, `unverified`, `external`, `unresolved` or `unparsed`.
    pub resolution: &'static str,
    pub crate_name: Option<String>,
    pub target_file: Option<String>,
    pub target_name: Option<String>,
}

pub(super) struct UseLimit {
    pub file: String,
    pub line: u32,
    pub detail: String,
}

pub(super) struct CallResolution {
    pub file: String,
    pub end: (u32, u32),
    pub text: String,
    pub method_name: Option<String>,
    pub detail: Option<String>,
    pub outcome: Outcome,
}

pub(super) enum Outcome {
    Resolved { file: String, name: String },
    External,
    Dispatch,
    Unresolved,
    Ambiguous(usize),
}

pub(super) struct Resolved {
    pub calls: Vec<CallResolution>,
    pub sites: Vec<UseSite>,
    pub limits: Vec<UseLimit>,
}

pub(super) use self::resolve::resolve_uses;
