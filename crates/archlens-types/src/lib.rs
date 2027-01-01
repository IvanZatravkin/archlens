//! @feature native-rust-engine-port
//! Shared snapshot, language and fact contracts for static analysis.

pub mod graph;
pub mod languages;
mod naga_version;
mod provider;
pub mod rust;
pub mod snapshot;
pub mod ts;
pub mod ts_types;

pub use graph::attach::{Family, JoinKey};
pub use naga_version::NAGA_VERSION;
pub use snapshot::{
    CapturedEntry, ChannelConfig, ChannelEndpointConfig, Config, EngineSnapshot, Rule, Snapshot,
};
pub use ts::{
    BinaryOpKind, DeclListKind, DiagnosticInfo, FileId, ImportAttribute, ModuleTarget,
    ModuleTargetState, NodeId, ResolutionLimit, ScriptContext, SignatureId, SignatureKind,
    SignatureParts, Span, SymbolId, SymbolInfo, SyntaxKind, TsProgramInput, TypeGroup, TypeId,
    TypeMembers, UncapturedEntry, VIRTUAL_ROOT, collapse_space, is_js_space,
};

pub use ts_types::{
    DeclRef, DeclarationEvidence, DynamicBoundary, EngineEntity, EngineLimit, EngineLocation,
    EngineRelation, ExportEvidence, LegacyEvidencePos, LegacySymbolRef, ModuleEvidence,
    ModuleObservation, SelectedRow, SignatureEvidence, SymbolObservation, SymbolRelationFact,
    SymbolRoute, TypeScriptCollectionOutput, TypeScriptEvidence, TypeScriptProbes, WorkerEntryRef,
};
