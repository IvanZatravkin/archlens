use archlens_types::{NodeId, SyntaxKind};
use indexmap::IndexSet;

#[derive(Clone, Debug)]
pub(super) struct Invocation {
    pub(super) context: String,
    pub(super) procedure: String,
}

pub(super) struct CallSite<'a> {
    pub(super) node: NodeId,
    pub(super) expression: NodeId,
    pub(super) expression_kind: SyntaxKind,
    pub(super) method: Option<&'a str>,
    pub(super) call_arguments: &'a [NodeId],
    pub(super) args: &'a [IndexSet<String>],
    pub(super) receiver: &'a IndexSet<String>,
    pub(super) invocation: &'a Invocation,
    pub(super) depth: usize,
}
