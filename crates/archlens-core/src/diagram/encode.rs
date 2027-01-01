//! Mirrors `src/diagram/encode.ts`: the text agents read for a resolved diagram.

use super::model::{DiagramsData, ResolvedBox, ResolvedDiagram};

// @topic mermaid-diagram-checking
/// An agent-facing form of one resolved diagram; another encoder can replace this one without
/// touching resolution.
pub trait DiagramEncoder {
    fn version(&self) -> &'static str;
    fn overview(&self, data: &DiagramsData, diagram: &ResolvedDiagram) -> String;
    fn r#box(&self, data: &DiagramsData, diagram: &ResolvedDiagram, r#box: &ResolvedBox) -> String;
}

mod diagram_text;

#[cfg(test)]
mod tests;

pub use self::diagram_text::{COMPACT_TEXT, CompactText};
