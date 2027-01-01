//! Pure analysis of captured project snapshots and review inputs.
//! @feature decision-and-execution-analysis

pub mod decision;
pub mod execution;
mod extension_normaliser;
pub mod review_bundle;
mod rust_graph;

pub use decision::{DecisionNormalisedOutput, extract_decisions, normalise_decision};
pub use execution::{ExecutionNormalisedOutput, extract_execution, normalise_execution};
pub use rust_graph::build_rust_graph;
