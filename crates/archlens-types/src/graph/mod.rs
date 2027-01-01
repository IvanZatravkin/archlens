//! @feature unified-query-engine-cross-source-queries

use crate::ts_types::{EngineEntity, EngineLimit};
use std::collections::BTreeSet;

pub mod activity;
pub mod attach;
pub use crate::languages;
pub use crate::provider::{
    ClassFact, LimitScope, Located, Provider, ProviderError, ProviderOutput, SourceTreeFacts,
    ValueFacts, ValueIndex, ValueQuery, ValueRequest, WgslBindingKind, WgslCallFact, WgslCallKind,
    WgslCallShape, WgslEntryAccessMode, WgslFacts, WgslFileFact, WgslFunctionFact, WgslGap,
    WgslImportFact, WgslImportResolution, WgslIrBinding, WgslIrCall, WgslIrEntryAccess,
    WgslIrEntryIo, WgslIrEntryPoint, WgslIrFunction, WgslIrOnly, WgslIrStruct, WgslIrStructField,
    WgslPosition, WgslResourceClass, WgslSpan, WgslStage, WgslStorageAccess, WgslSyntaxBinding,
    WgslWeslLimit,
};

// @topic query-engine-evaluation
/// Per provider, what decides whether a query over it can answer.
#[derive(Clone, Debug, Default)]
pub struct ProviderCoverage {
    pub provider: String,
    pub collected: BTreeSet<String>,
    pub universe: Vec<String>,
    pub source_globs: Vec<String>,
    pub excluded_directories: Vec<String>,
}

// @topic query-engine-evaluation
/// What the store takes from the snapshot rather than from a provider.
#[derive(Clone, Debug, Default)]
pub struct SnapshotFacts {
    /// Paths that were not captured: `uncaptured` limits with a `path_kind` and no provider.
    pub uncaptured: Vec<EngineLimit>,
    /// Existing non-module files; `None` when the run has no file listing.
    pub repository_files: Option<Vec<EngineEntity>>,
    /// `dependencyTypes: "off"`.
    pub dependency_types_off: bool,
}
