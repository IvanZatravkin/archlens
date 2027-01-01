//! arch-engine `rust/architecture/*`: declarations, members, module metrics and the call, unsafe,
//! lint, type, initializer and ignored-test sites of one file.

use super::syntax;

mod attributes;
mod expressions;
mod facts;
mod initializers;
mod items;
mod members;
mod metrics;
mod scope;
mod signatures;
#[cfg(test)]
mod tests;
mod types;
mod walk;

pub(super) use self::expressions::{callee_name, expression_macro, receiver_name};
pub(super) use self::facts::{ALL_FAMILIES, Facts, Item};
pub(super) use self::walk::facts;
