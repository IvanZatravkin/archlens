//! @feature rust-and-wgsl-analysis

pub mod graph {
    pub mod rust;
}
pub mod rust;

pub use rust::{RawRustComment, extract_rust_comments};
