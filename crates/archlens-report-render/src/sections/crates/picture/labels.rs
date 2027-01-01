use crate::picture::{TextClass, advance};

pub(super) fn text_width(label: &str, sub: Option<&str>) -> f64 {
    advance(TextClass::Title, label).max(sub.map_or(0.0, |s| advance(TextClass::Sub, s)))
}
