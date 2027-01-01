//! Port of `src/report/picture.ts`; ELK lays out cross-lane ports while Rust draws the lanes and routes.

mod boxes;
mod columns;
mod frames;
mod gaps;
mod geometry;
mod gutters;
mod labels;
mod layout;
mod place;
mod ports;
mod routes;
mod rows;
mod signatures;
mod sizing;
mod stack;
mod svg;
mod wrap;

#[cfg(test)]
mod tests;

pub use geometry::{
    BoxGeometry, LabelledRect, LaneGeometry, PictureFont, PictureGeometry, Point, ProofPill, Rect,
    TextClass, TextLine, WireGeometry, ZoomLinkGeometry, picture_font,
};
pub(crate) use layout::layout_picture;
pub use svg::{kind_words, kinds, picture_svg, text, tip_path};
pub use wrap::{advance, wrap};
