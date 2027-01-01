//! One segment of a path pattern as a regular expression, following `ast.js` of minimatch
//! (BlueOak-1.0.0, <https://blueoakcouncil.org/license/1.0.0>).
mod emit;
mod parse;

const STAR: &str = "[^/]*?";
const STAR_NO_EMPTY: &str = "[^/]+?";
const NO_DOT: &str = r"(?!\.)";
const NO_TRAVERSAL: &str = r"(?!(?:^|/)\.\.?(?:$|/))";
/// The nesting of extglobs beyond which they are literal text.
const MAX_EXTGLOB_DEPTH: usize = 2;
/// The parts that filling `!(…)` may copy for one entry of a list, or for all of one links file.
/// Each group about doubles the tree, so a pattern far inside the length limit would otherwise take
/// all memory.
pub(crate) const MAX_NEGATION_COPIES: usize = 10_000;

/// Why a pattern that does not fit what is left of that is refused.
pub(crate) fn over_copy_budget() -> String {
    format!("its !(…) groups expand to more than {MAX_NEGATION_COPIES} parts")
}

pub(super) enum Parsed {
    Literal(String),
    Expression { source: String, unicode: bool },
}

#[derive(Clone)]
enum Part {
    Text(String),
    Node(usize),
}

struct AstNode {
    /// `!`, `?`, `+`, `*` or `@` for an extglob; `None` for a sequence.
    kind: Option<char>,
    parts: Vec<Part>,
    parent: Option<usize>,
    parent_index: usize,
    /// An extglob whose last alternative is empty.
    empty: bool,
    magic: bool,
}

/// minimatch's syntax tree; node 0 is the root.
pub(super) struct Tree {
    nodes: Vec<AstNode>,
    negations: Vec<usize>,
    filled: bool,
    unicode: bool,
    /// Why this segment cannot be matched as JavaScript matches it.
    refused: Option<&'static str>,
}

impl Tree {
    fn child(&self, node: usize, index: usize) -> Option<usize> {
        match self.nodes[node].parts.get(index) {
            Some(Part::Node(child)) => Some(*child),
            _ => None,
        }
    }
}
