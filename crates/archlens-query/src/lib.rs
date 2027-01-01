//! Evaluate authored queries over a captured fact graph.
//! @feature unified-query-engine-cross-source-queries

mod attach;
mod query;

pub use attach::Unmeasured;
pub use query::{
    BatchCollection, BatchStore, EngineQuery, FileSelection, QueryError, QueryResult,
    batch_collection, files_only, imports_only, needs_project, referenced_families,
    requested_families,
};
