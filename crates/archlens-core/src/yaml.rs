//! YAML parsed with yaml's core schema and `prettyErrors` wording.

use indexmap::IndexMap;

mod compose;
mod events;
mod indent;
mod locations;
mod scalars;
mod wording;

use locations::{Mark, located};

/// Deeper documents would exhaust the stack of anything that walks the tree.
pub const MAX_DEPTH: usize = 512;

const ALIAS_REFUSED: &str = "Alias resolution is disabled";

/// Tags of YAML 1.1 types that YAML reads as their type even under the core schema.
const REFUSED_TAGS: [&str; 6] = ["binary", "merge", "omap", "pairs", "set", "timestamp"];

// @topic yaml-parsing
/// 1-based line and 1-based UTF-16 column.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Position {
    pub line: usize,
    pub column: usize,
}

// @topic yaml-parsing
#[derive(Clone, Debug, PartialEq)]
pub struct Node {
    pub value: Value,
    /// Where the node starts.
    pub position: Position,
}

// @topic yaml-parsing
#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    List(Vec<Node>),
    /// JavaScript property order: array-index keys ascending, then insertion order.
    Map(IndexMap<String, Node>),
}

// @topic yaml-parsing
/// The first document of a text and what is wrong with it.
#[derive(Clone, Debug)]
pub struct Document {
    /// `None` for an empty document. An alias reads as null.
    pub contents: Option<Node>,
    /// Full messages, in document order.
    pub errors: Vec<String>,
    aliased: bool,
}

impl Document {
    pub fn into_js(self) -> Result<Option<Node>, String> {
        if self.aliased {
            return Err(ALIAS_REFUSED.into());
        }
        Ok(self.contents)
    }
}

// @topic yaml-parsing
/// Fails on the first error.
pub fn parse(text: &str) -> Result<Option<Node>, String> {
    let mut document = parse_document(text);
    if !document.errors.is_empty() {
        return Err(document.errors.swap_remove(0));
    }
    document.into_js()
}

// @topic yaml-parsing
pub fn parse_document(text: &str) -> Document {
    let mut document = Document {
        contents: None,
        errors: Vec::new(),
        aliased: false,
    };
    if let Err(fatal) = compose::compose(text, &mut document) {
        document.errors.push(fatal);
    }
    document
}

#[cfg(test)]
mod tests;
