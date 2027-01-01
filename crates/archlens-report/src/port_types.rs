//! Port of `src/report/port-types.ts`.

mod normalize;
mod resolve;
mod rust;
mod sources;

#[cfg(test)]
mod tests;

pub use normalize::types_match_semantically;
pub use resolve::{ResolvePortDefsInput, resolve_referenced_port_definitions};
pub use sources::WgslStructFile;
