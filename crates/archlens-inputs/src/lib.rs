//! Parse captured inputs and join them to reviews without host I/O.
//! @feature unified-query-engine-data-providers

mod formats;
mod input;
pub mod join;

pub use formats::api::*;
pub use formats::{from_bundles, load, registry, validate};
