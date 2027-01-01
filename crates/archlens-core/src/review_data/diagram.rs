//! Checked diagrams, their premises and the supporting source sites.

use serde::{Deserialize, Serialize};

// @topic mermaid-diagram-checking
/// Generated copies whose file name encodes their source path; a trusted premise, never read from the target.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerCopyPremise {
    /// Directory directly holding the copies.
    pub directory: String,
    /// Directory the encoded name is relative to.
    pub source_root: String,
    /// Character that stands for `/` in a copy's name.
    pub separator: String,
    /// Name endings removed before decoding.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suffixes: Option<Vec<String>>,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotRead {
    pub line: u32,
    pub text: String,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Site {
    pub file: String,
    pub line: u32,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoxSymbol {
    pub name: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub site: Option<Site>,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopDeclaration {
    pub name: String,
    pub file: String,
    pub incoming: u64,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedBox {
    pub id: String,
    pub label: String,
    pub kind: String,
    pub patterns: Vec<String>,
    pub packages: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// Production code files the box covers.
    pub files: Vec<String>,
    pub tests: u64,
    pub generated: u64,
    pub symbols: Vec<BoxSymbol>,
    /// Declarations other boxes use most.
    pub top: Vec<TopDeclaration>,
    pub unresolved_calls: u64,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkCount {
    pub edges: u64,
    pub sites: u64,
    pub kinds: Vec<String>,
    /// Edges whose target is a generated copy counted toward its source file's box.
    pub via_copies: u64,
    pub samples: Vec<Site>,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OppositeLink {
    pub edges: u64,
    pub kinds: Vec<String>,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArrowCheck {
    pub from: String,
    pub to: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub line: u32,
    pub kind: String,
    /// False when the links file states no kind and the arrow is checked as `uses`.
    pub stated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub purpose: Option<String>,
    #[serde(flatten)]
    pub count: LinkCount,
    pub status: String,
    /// Inheritance direction found for `extends`: `drawn` means `from` extends `to`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code_direction: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opposite: Option<OppositeLink>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmittedLink {
    pub from: String,
    pub to: String,
    #[serde(flatten)]
    pub count: LinkCount,
    pub type_only: bool,
    /// `to` reaches `from` through drawn arrows.
    pub child_to_parent: bool,
    pub folded: bool,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagramLinks {
    pub path: String,
    pub origin: String,
    pub hash: String,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagramDoc {
    pub path: String,
    pub block: u32,
    pub line: u32,
    pub direction: String,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagramScope {
    pub patterns: Vec<String>,
    pub files: u64,
    pub uncovered: Vec<String>,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileOverlap {
    pub file: String,
    pub boxes: Vec<String>,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HelperUse {
    pub target: String,
    pub edges: u64,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedDiagram {
    pub id: String,
    pub links: DiagramLinks,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doc: Option<DiagramDoc>,
    pub scope: DiagramScope,
    pub boxes: Vec<ResolvedBox>,
    pub arrows: Vec<ArrowCheck>,
    pub omitted: Vec<OmittedLink>,
    /// Code files matched by several boxes; assigned to none.
    pub overlaps: Vec<FileOverlap>,
    /// Edges from boxes into helper folds and unmapped generated copies.
    pub helpers: Vec<HelperUse>,
    pub not_read: Vec<NotRead>,
    pub problems: Vec<String>,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnmappedCopy {
    pub file: String,
    pub candidates: Vec<String>,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerCopyResult {
    #[serde(flatten)]
    pub premise: WorkerCopyPremise,
    pub mapped: u64,
    /// Copies decoding to no captured source file, or to several.
    pub unmapped: Vec<UnmappedCopy>,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedHelperFolds {
    pub packages: Vec<String>,
    pub files: Vec<String>,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagramPremises {
    pub worker_copies: Vec<WorkerCopyResult>,
    pub helper_folds: ResolvedHelperFolds,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagramsData {
    pub schema_version: u32,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    pub matcher: String,
    pub premises: DiagramPremises,
    pub diagrams: Vec<ResolvedDiagram>,
}
