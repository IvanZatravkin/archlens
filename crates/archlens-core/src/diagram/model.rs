//! Mirrors `src/diagram/model.ts`: diagram configuration, links files and checked diagrams.

use serde::{Deserialize, Serialize};

pub use super::links::{ArrowClaim, BoxClaim, LinksFile, LinksSource};
pub use crate::review_data::diagram::*;

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HelperFolds {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub packages: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<String>>,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagramConfig {
    /// Patterns locating links files in the capture.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub links: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worker_copies: Option<Vec<WorkerCopyPremise>>,
    /// Targets every box uses; folded into one summary instead of box pairs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub helper_folds: Option<HelperFolds>,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MermaidBox {
    pub id: String,
    pub label: String,
    pub line: u32,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MermaidArrow {
    pub from: String,
    pub to: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub line: u32,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MermaidBlock {
    /// Document line of the opening fence.
    pub line: u32,
    pub boxes: Vec<MermaidBox>,
    pub arrows: Vec<MermaidArrow>,
    pub not_read: Vec<NotRead>,
    /// Absent when the block is not a `graph`/`flowchart` diagram.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direction: Option<String>,
}
