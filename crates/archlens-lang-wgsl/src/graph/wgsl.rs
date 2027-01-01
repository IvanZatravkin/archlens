//! arch-engine `wgsl/{bridge,facts,normalise,spans}` for the Naga-only parser the command loads:
//! no authored syntax is collected, so every file fact is an IR-only one. Which source a file is
//! parsed from (composition) is the caller's choice.

mod collect;
mod imports;
mod ir;
mod normalise;
mod output;
mod positions;
#[cfg(test)]
mod tests;

pub use self::collect::{WGSL_EXCLUDED_DIRECTORIES, WGSL_SOURCE_GLOB, collect_wgsl, wgsl_sources};
pub use self::ir::{NagaError, NagaIr, NagaModule, ParsedShader, parse_ir};
