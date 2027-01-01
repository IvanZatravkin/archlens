//! Port of `src/report/contract-proof.ts`.
//!
//! The signature scanners work on UTF-16 units ([`archlens_report_model::text_scan`]). The ones that `port-types.ts`
//! repeats are shared with [`crate::port_types`], which passes its own literal skipper.

mod arity;
mod endpoints;
mod wgsl;

#[cfg(test)]
mod tests;

pub use arity::{SignatureArity, parse_signature_arity};
pub use endpoints::{canonicalize_arrow_endpoints, normalize_port_id};
pub use wgsl::{
    NagaModeCompatibility, ShaderStage, WgslSlotInfo, is_frame_read_mode, is_frame_write_mode,
    naga_mode_compatibility, parse_wgsl_slot, wgsl_texture_scalar,
};

pub(crate) use arity::{
    callable_params, find_top_level, is_receiver_param, is_word, is_word_start, skip_balanced,
    split_top_level,
};
