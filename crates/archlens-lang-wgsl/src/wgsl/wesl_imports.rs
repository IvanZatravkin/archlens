//! WESL import declarations, resolved against the captured snapshot (arch-engine 0.2.5 `wgsl/wesl`).

mod imports;
mod lexer;
mod manifest;
mod resolution;
#[cfg(test)]
mod tests;

pub(crate) use self::resolution::WeslContext;
