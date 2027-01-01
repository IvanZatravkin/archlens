use super::{Anchors, Collector, Facts, Spec};

pub(super) const SPEC: Spec = Spec {
    display_name: "Rust",
    extensions: &["rs"],
    collector: Collector::Rust,
    anchors: Anchors::Native,
    case_sensitive: false,
    exports: true,
    facts: Facts::PrimarySuffix,
};

pub(super) const DISPATCH: &str = "Rust method/closure dispatch cannot be statically resolved";
