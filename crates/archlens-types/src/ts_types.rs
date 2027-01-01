use crate::ts::{ModuleTarget, Span};
use serde::{Deserialize, Serialize};
use serde_json::Value;

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclRef {
    pub file: String,
    pub kind: String,
    pub name: String,
    pub qualified_name: String,
    pub start: u32,
}

impl DeclRef {
    pub fn logical_id(&self) -> String {
        format!("{}#{}:{}", self.file, self.kind, self.qualified_name)
    }
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureEvidence {
    pub location: Span,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub declared_source: Option<String>,
    pub basis: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclarationEvidence {
    #[serde(rename = "ref")]
    pub decl_ref: DeclRef,
    pub location: Span,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<DeclRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub component: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub callable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub type_only: Option<bool>,
    pub signature: String,
    pub signature_evidence: Vec<SignatureEvidence>,
    pub fingerprint: String,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportEvidence {
    pub name: String,
    pub type_only: bool,
    pub location: Span,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<DeclRef>,
    pub signature: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature_evidence: Option<SignatureEvidence>,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleEvidence {
    pub file: String,
    pub lines: u32,
    pub semantic_fingerprint: String,
    pub exports: Vec<ExportEvidence>,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleObservation {
    pub kind: String,
    /// Query evidence only. None means the captured projects do not settle emission.
    #[serde(skip)]
    pub runtime: Option<bool>,
    pub span: Span,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<DeclRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub specifier: Option<String>,
    pub text: String,
    pub fingerprint: String,
    pub target: ModuleTarget,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolRoute {
    pub specifier: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entry_file: Option<String>,
    pub implementation_file: String,
    pub via: String,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolObservation {
    pub span: Span,
    pub kind: String,
    pub operand: String,
    pub text: String,
    pub fingerprint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<DeclRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<DeclRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_signature: Option<Span>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub candidates: Option<Vec<Span>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub require_is_shadowed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_package: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route: Option<SymbolRoute>,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerEntryRef {
    pub specifier: String,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DynamicBoundary {
    pub span: Span,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<DeclRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worker_entry: Option<Option<WorkerEntryRef>>,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacySymbolRef {
    pub file_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub qualified_name: Option<String>,
    pub line: u32,
    pub column: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_column: Option<u32>,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyEvidencePos {
    pub file_path: String,
    pub line: u32,
    pub column: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_column: Option<u32>,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolRelationFact {
    pub source: LegacySymbolRef,
    pub kind: String,
    pub evidence: LegacyEvidencePos,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operand_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<LegacySymbolRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_text: Option<String>,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeScriptEvidence {
    pub modules: Vec<ModuleEvidence>,
    pub declarations: Vec<DeclarationEvidence>,
    pub module_sites: Vec<ModuleObservation>,
    pub symbol_sites: Vec<SymbolObservation>,
    pub dynamic_boundaries: Vec<DynamicBoundary>,
    pub diagnostics: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url_compatibility: Option<String>,
}

fn is_zero(v: &u32) -> bool {
    *v == 0
}

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineLocation {
    pub file: String,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub line: u32,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub column: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_column: Option<u32>,
}

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineEntity {
    pub id: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subkind: Option<String>,
    pub provider: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub qualified_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exported: Option<bool>,
    pub location: EngineLocation,
    pub certainty: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attrs: Option<Value>,
}

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineRelation {
    pub kind: String,
    pub from: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub site: Option<String>,
    pub provider: String,
    pub location: EngineLocation,
    pub certainty: String,
    pub resolved: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attrs: Option<Value>,
}

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct ImportGap {
    pub specifier: String,
    pub runtime: bool,
    pub reason: String,
    pub location: EngineLocation,
}

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct UncertainImportSite {
    pub gap: ImportGap,
    pub detailed_only: bool,
}

// @topic query-engine-evaluation
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineLimit {
    /// Empty for a limit that no provider owns.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub provider: String,
    pub kind: String,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<EngineLocation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub type_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub specifier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip)]
    pub import_gap: Option<ImportGap>,
}

pub type SelectedRow = ((String, u32, u32), Option<(String, u32, u32)>);

// @topic ts-compiler-adapter
/// Raw probe rows observed during TypeScript collection (used by `archlens-replay` to emit `type.rows` and `selected.rows`).
#[derive(Clone, Debug, Default)]
pub struct TypeScriptProbes {
    /// `(file, start_u16, end_u16) -> formatted type string`
    pub type_rows: Vec<((String, u32, u32), String)>,
    /// `(file, start_u16, end_u16) -> Option<(decl_file, decl_start_u16, decl_end_u16)>`
    pub selected_rows: Vec<SelectedRow>,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug)]
pub struct TypeScriptCollectionOutput {
    pub evidence: TypeScriptEvidence,
    pub symbol_relations: Vec<SymbolRelationFact>,
    pub entities: Vec<EngineEntity>,
    pub relations: Vec<EngineRelation>,
    pub limits: Vec<EngineLimit>,
    pub probes: TypeScriptProbes,
}
