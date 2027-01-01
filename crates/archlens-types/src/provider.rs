//! What a provider contributes to the fact graph, and the typed facts some providers add beside it
//! (arch-engine 0.2.5: `engine/store`, `querying/source-tree-facts`, `wgsl/facts`, `wgsl/bridge`,
//! `wgsl/ir-contracts`, `wgsl/wesl`).

use std::collections::{BTreeMap, BTreeSet};

use crate::languages::Language;
use crate::snapshot::EngineSnapshot;
use crate::ts_types::{EngineEntity, EngineLimit, EngineRelation, UncertainImportSite};
use serde::{Deserialize, Serialize};

// @topic query-engine-evaluation
/// One language's collection over a snapshot.
pub trait Provider {
    fn name(&self) -> &str;

    fn source_globs(&self) -> Vec<String>;

    fn excluded_directories(&self) -> Vec<String>;

    /// The files the provider covers, known even when collection fails.
    fn sources(&self, snapshot: &EngineSnapshot) -> Vec<String>;

    fn collect(&mut self, snapshot: &EngineSnapshot) -> Result<ProviderOutput, ProviderError>;

    /// Providers that read requested values can share their parsed sources with graph collection.
    fn collect_with_values(
        &mut self,
        snapshot: &EngineSnapshot,
        _requests: &[ValueRequest],
    ) -> Result<ProviderOutput, ProviderError> {
        self.collect(snapshot)
    }
}

// @topic query-engine-evaluation
/// A collection that produced nothing; the engine records it as a limit, never as an empty answer.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum ProviderError {
    /// The provider could not start: `not-collected`.
    #[error("{0}")]
    Unavailable(String),
    /// Collection failed: `parse-error`.
    #[error("{0}")]
    Failed(String),
}

// @topic query-engine-evaluation
/// The query families and subjects whose completeness a limit changes.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct LimitScope {
    pub families: Vec<String>,
    pub subjects: Option<Vec<String>>,
    pub paths: Option<Vec<String>>,
}

// @topic query-engine-evaluation
/// What one provider contributes. A family absent from `collected` is never an empty answer.
#[derive(Clone, Debug, Default)]
pub struct ProviderOutput {
    pub provider: String,
    pub entities: Vec<EngineEntity>,
    pub relations: Vec<EngineRelation>,
    pub limits: Vec<EngineLimit>,
    /// Keyed by index into `limits`.
    pub limit_families: BTreeMap<usize, Vec<String>>,
    /// Keyed by index into `limits`.
    pub limit_scopes: BTreeMap<usize, LimitScope>,
    /// External import sites whose local or external status is uncertain.
    pub uncertain_import_sites: BTreeMap<String, UncertainImportSite>,
    pub values: ValueIndex,
    pub collected: BTreeSet<String>,
    /// Source-selection rules deciding whether omitted directories could hide this provider's inputs.
    pub source_globs: Vec<String>,
    pub excluded_directories: Vec<String>,
    /// Every source file the provider covers, or was meant to cover when it failed.
    pub universe: Vec<String>,
    pub source_tree: Option<SourceTreeFacts>,
    pub wgsl: Option<WgslFacts>,
}

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum ValueQuery {
    Exports {
        file: String,
        name: String,
    },
    Entries(String),
    /// Extra syntax sites collected alongside component JSX in a full graph.
    IntrinsicJsx,
    /// Propagates external package imports to unresolved JSX sites without `node_modules`.
    ExternalJsx,
    RustModules,
}

impl ValueQuery {
    pub fn language(&self) -> Language {
        match self {
            Self::Exports { .. } | Self::Entries(_) | Self::IntrinsicJsx | Self::ExternalJsx => {
                Language::TypeScript
            }
            Self::RustModules => Language::Rust,
        }
    }
}

// @topic query-engine-evaluation
#[derive(Clone, Debug)]
pub struct ValueRequest {
    pub query: ValueQuery,
    pub globs: Option<Vec<String>>,
}

// @topic query-engine-evaluation
#[derive(Clone, Debug, Default)]
pub struct ValueFacts {
    /// Syntax-only selections can include files outside the resolved module graph.
    pub source: Option<Box<EngineEntity>>,
    pub items: Vec<EngineEntity>,
    pub limits: Vec<EngineLimit>,
}

/// Keep targeted observations out of the graph visible to unrelated recipes.
pub type ValueIndex = BTreeMap<ValueQuery, BTreeMap<String, ValueFacts>>;

// @topic query-engine-evaluation
/// The part of `SourceTreeFacts` that report queries read outside the graph.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct SourceTreeFacts {
    pub classes: Vec<ClassFact>,
}

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct ClassFact {
    pub file_path: String,
    pub name: String,
    pub qualified_name: Option<String>,
    pub exported: bool,
    pub is_abstract: bool,
    pub line: u32,
    pub column: u32,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Debug, Default, PartialEq)]
pub struct WgslFacts {
    pub files: Vec<WgslFileFact>,
    pub syntax_collected: bool,
}

// @topic wgsl-shader-analysis
/// 1-based line and column.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WgslPosition {
    pub line: u32,
    pub column: u32,
}

// @topic wgsl-shader-analysis
/// Byte range in the file.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct WgslSpan {
    pub start: u32,
    pub end: u32,
}

// @topic wgsl-shader-analysis
/// A fact with the positions of its span, when they could be mapped.
#[derive(Clone, Debug, PartialEq)]
pub struct Located<T> {
    pub fact: T,
    pub start: Option<WgslPosition>,
    pub end: Option<WgslPosition>,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum WgslStage {
    Vertex,
    Fragment,
    Compute,
    Other,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum WgslResourceClass {
    SampledTexture,
    Sampler,
    UniformBuffer,
    StorageTexture,
    StorageBuffer,
    Other,
}

impl WgslResourceClass {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SampledTexture => "sampled-texture",
            Self::Sampler => "sampler",
            Self::UniformBuffer => "uniform-buffer",
            Self::StorageTexture => "storage-texture",
            Self::StorageBuffer => "storage-buffer",
            Self::Other => "other",
        }
    }
}

// @topic wgsl-shader-analysis
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum WgslStorageAccess {
    Load,
    Store,
    LoadStore,
    Atomic,
}

impl WgslStorageAccess {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Load => "load",
            Self::Store => "store",
            Self::LoadStore => "load_store",
            Self::Atomic => "atomic",
        }
    }
}

// @topic wgsl-shader-analysis
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum WgslEntryAccessMode {
    Read,
    Write,
    ReadWrite,
}

impl WgslEntryAccessMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
            Self::ReadWrite => "read_write",
        }
    }
}

// @topic wgsl-shader-analysis
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum WgslCallShape {
    Expression,
    Statement,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum WgslCallKind {
    User,
    Builtin,
    Constructor,
    Unknown,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum WgslBindingKind {
    Parameter,
    Local,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Debug, PartialEq)]
pub struct WgslSyntaxBinding {
    pub kind: WgslBindingKind,
    pub name: String,
    pub name_span: WgslSpan,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Debug, PartialEq)]
pub struct WgslCallFact {
    pub name: String,
    pub shape: WgslCallShape,
    pub name_span_valid: bool,
    pub name_span: WgslSpan,
    pub phrase: WgslSpan,
    pub start: Option<WgslPosition>,
    pub end: Option<WgslPosition>,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Debug, PartialEq)]
pub struct WgslIrCall {
    pub callee: Option<String>,
    pub target: Option<String>,
    pub call_kind: WgslCallKind,
    pub span: WgslSpan,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Debug, PartialEq)]
pub struct WgslFunctionFact {
    pub name: String,
    pub stage: Option<WgslStage>,
    pub stage_conflict: bool,
    pub bindings: Vec<WgslSyntaxBinding>,
    pub file_path: String,
    pub span: WgslSpan,
    pub start: Option<WgslPosition>,
    pub end: Option<WgslPosition>,
    pub calls: Vec<WgslCallFact>,
    pub ir_calls: Option<Vec<WgslIrCall>>,
    pub is_trivial: Option<bool>,
    pub canonical_form: Option<String>,
    pub helper_equivalence_version: Option<String>,
    pub helper_equivalence_form: Option<String>,
    pub helper_equivalence_error: Option<String>,
}

// @topic wgsl-shader-analysis
/// A function known to Naga alone.
#[derive(Clone, Debug, PartialEq)]
pub struct WgslIrFunction {
    pub name: String,
    pub span: WgslSpan,
    pub stage: Option<WgslStage>,
    pub location_derived: bool,
    pub is_trivial: bool,
    pub canonical_form: String,
    pub helper_equivalence_version: Option<String>,
    pub helper_equivalence_form: Option<String>,
    pub helper_equivalence_error: Option<String>,
    pub calls: Vec<WgslIrCall>,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Debug, PartialEq)]
pub struct WgslIrBinding {
    pub name: Option<String>,
    pub group: u32,
    pub binding: u32,
    pub address_space: String,
    pub storage_access: Option<WgslStorageAccess>,
    pub resource_class: WgslResourceClass,
    pub wgsl_type: String,
    pub struct_name: Option<String>,
    pub span: WgslSpan,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Debug, PartialEq)]
pub struct WgslIrStructField {
    pub name: String,
    pub wgsl_type: String,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Debug, PartialEq)]
pub struct WgslIrStruct {
    pub name: String,
    pub span: WgslSpan,
    pub fields: Vec<WgslIrStructField>,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Debug, PartialEq)]
pub struct WgslIrEntryIo {
    pub name: Option<String>,
    pub wgsl_type: String,
    pub binding: Option<String>,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Debug, PartialEq)]
pub struct WgslIrEntryAccess {
    pub group: u32,
    pub binding: u32,
    pub name: Option<String>,
    pub access: WgslEntryAccessMode,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Debug, PartialEq)]
pub struct WgslIrEntryPoint {
    pub name: String,
    pub stage: WgslStage,
    pub span: WgslSpan,
    pub inputs: Vec<WgslIrEntryIo>,
    pub outputs: Vec<WgslIrEntryIo>,
    pub accesses: Vec<WgslIrEntryAccess>,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum WgslImportResolution {
    Local,
    Unresolved,
    Uncaptured,
    Unparsed,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Debug, PartialEq)]
pub struct WgslImportFact {
    pub file_path: String,
    pub line: u32,
    pub column: u32,
    pub end_line: u32,
    pub end_column: u32,
    pub statement_line: u32,
    pub statement_column: u32,
    pub specifier: String,
    pub target_path: String,
    pub resolution: WgslImportResolution,
    pub target_file: Option<String>,
    pub detail: Option<String>,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Debug, PartialEq)]
pub struct WgslWeslLimit {
    pub file_path: String,
    pub line: Option<u32>,
    pub column: Option<u32>,
    pub target_file: Option<String>,
    /// A `Limit.kind`.
    pub kind: String,
    pub families: Vec<String>,
    pub detail: String,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Debug, PartialEq)]
pub struct WgslGap {
    pub family: String,
    pub count: u32,
}

// @topic wgsl-shader-analysis
/// Naga facts of a file whose authored syntax was not collected.
#[derive(Clone, Debug, PartialEq)]
pub struct WgslIrOnly {
    pub unavailable: String,
    pub wesl_compiled: Option<bool>,
    pub functions: Vec<Located<WgslIrFunction>>,
    pub bindings: Option<Vec<Located<WgslIrBinding>>>,
    pub structs: Option<Vec<Located<WgslIrStruct>>>,
    pub entry_points: Option<Vec<Located<WgslIrEntryPoint>>>,
    pub error: Option<String>,
    pub message: Option<String>,
    pub error_spans: Option<Vec<Located<WgslSpan>>>,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Debug, Default, PartialEq)]
pub struct WgslFileFact {
    pub file_path: String,
    pub functions: Vec<WgslFunctionFact>,
    pub types: Vec<String>,
    pub bindings: Option<Vec<Located<WgslIrBinding>>>,
    pub structs: Option<Vec<Located<WgslIrStruct>>>,
    pub entry_points: Option<Vec<Located<WgslIrEntryPoint>>>,
    pub imports: Option<Vec<WgslImportFact>>,
    pub wesl_limits: Option<Vec<WgslWeslLimit>>,
    pub error: Option<String>,
    pub unavailable: Option<String>,
    pub gap: Option<WgslGap>,
    pub ir_error: Option<String>,
    pub ir_message: Option<String>,
    pub helper_equivalence_version: Option<String>,
    pub ir_error_spans: Option<Vec<Located<WgslSpan>>>,
    pub ir_only: Option<WgslIrOnly>,
}
