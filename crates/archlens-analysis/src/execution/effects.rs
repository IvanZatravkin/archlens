use archlens_tsrs::TsSession;
use archlens_types::NodeId;
use indexmap::IndexSet;

use super::bindings::BindingState;
use super::events::EventState;
use super::index::CompilerIndex;
use super::invocation::Invocation;
use super::messages::MessageState;
use super::pass_state::PassState;
use super::round::Round;
use super::values::ValueState;

pub(super) type EvalFn = for<'a, 'p> fn(
    &mut Effects<'p>,
    &mut TsSession<'a>,
    Option<NodeId>,
    &Invocation,
    usize,
) -> IndexSet<String>;

pub(super) struct Effects<'p> {
    pub(super) controller: &'p mut PassState,
    pub(super) round: &'p mut Round,
    pub(super) index: &'p mut CompilerIndex,
    pub(super) values: &'p mut ValueState,
    pub(super) events: &'p mut EventState,
    pub(super) messages: &'p mut MessageState,
    pub(super) bindings: &'p mut BindingState,
}
