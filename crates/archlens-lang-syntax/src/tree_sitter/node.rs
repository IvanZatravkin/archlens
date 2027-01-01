//! web-tree-sitter parses JavaScript strings, so trees are built from UTF-16 and every column
//! counts UTF-16 code units.

use tree_sitter::{Node, Parser, Tree};

use archlens_types::ts_types::EngineLocation;

pub(super) fn site_id_of(provider: &str, subkind: &str, at: &EngineLocation) -> String {
    format!(
        "{provider}:site.{subkind}:{}#{}:{}:{}:{}",
        at.file,
        at.line,
        at.column,
        at.end_line.unwrap_or(at.line),
        at.end_column.unwrap_or(at.column)
    )
}

pub(super) struct Source {
    units: Vec<u16>,
}

impl Source {
    pub(super) fn new(text: &str) -> Self {
        Self {
            units: text.encode_utf16().collect(),
        }
    }

    pub(super) fn parse(&self, parser: &mut Parser) -> Option<Tree> {
        parser.parse_utf16_le(&self.units, None)
    }

    pub(super) fn text(&self, node: Node<'_>) -> String {
        String::from_utf16_lossy(node.utf16_text(&self.units))
    }
}

/// `locationOf`: 1-based, end included.
pub(super) fn location(file: &str, node: Node<'_>) -> EngineLocation {
    let (start, end) = (node.start_position(), node.end_position());
    EngineLocation {
        file: file.to_string(),
        line: start.row as u32 + 1,
        column: start.column as u32 / 2 + 1,
        end_line: Some(end.row as u32 + 1),
        end_column: Some(end.column as u32 / 2 + 1),
    }
}

pub(super) fn named_children<'t>(node: Node<'t>) -> Vec<Node<'t>> {
    let mut cursor = node.walk();
    node.named_children(&mut cursor).collect()
}

/// Visits `node` and its named descendants in source order, without recursion because captured
/// source can nest arbitrarily deeply. Returning `false` skips a node's children.
pub(super) fn preorder<'t>(node: Node<'t>, mut visit: impl FnMut(Node<'t>) -> bool) {
    let mut stack = vec![node];
    while let Some(node) = stack.pop() {
        if visit(node) {
            stack.extend(named_children(node).into_iter().rev());
        }
    }
}
