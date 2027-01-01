//! @feature checked-change-reports

pub mod contract_svg;
mod elk;
mod highlight;
pub mod html;
mod html_values;
pub mod picture;
pub mod picture_route;
mod query_limits;
mod report_footer;
mod sections;
pub mod text;
mod text_ledger;

include!(concat!(env!("OUT_DIR"), "/elkjs_bundle.rs"));

// @topic elk-graph-layout
/// The embedded ELK bundle shared by report layouts and the review viewer.
pub fn embedded_elkjs() -> Option<&'static str> {
    ELKJS_BUNDLE
}

pub use archlens_drawing::Element;
pub use query_limits::{GroupedLimit, LimitEntry, group_query_limits};
pub use sections::{
    BarLedger, layout_bar_picture, render_bar_html, render_bar_ledger, render_bar_text,
};
