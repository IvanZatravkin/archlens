//! Pure ArchLens review picture generator, permissive PNG rasterizer (`tiny-skia` + `ab_glyph` + `png`),
//! and summary/diagram formatting facade.
//! Zero filesystem I/O, zero subprocesses, and zero `tsrs_*` dependencies.
//! @feature review-picture-generation

mod adapters;
pub mod draw;
pub mod encode;
pub mod facts;
pub mod font;
pub mod model;
pub mod raster;
pub mod render;
pub mod verify;

#[macro_use]
mod registry;
pub mod views;

pub const BUNDLED_FONT_BYTES: &[u8] =
    include_bytes!("../../../src/pictures/LiberationSans-Regular.ttf");
