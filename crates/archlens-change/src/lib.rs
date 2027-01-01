//! @feature local-source-review

pub mod anchors;
pub mod change_flows;
pub mod change_queries;
pub mod change_route;
pub mod decision_compare;
pub mod decision_evaluate;
pub mod decision_identity;
pub mod diff;
pub mod execution_identity;
pub mod execution_queries;

pub use diff::compare;
