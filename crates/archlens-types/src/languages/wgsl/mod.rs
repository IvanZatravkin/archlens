use super::{Anchors, Collector, Facts, Spec};

pub(super) const SPEC: Spec = Spec {
    display_name: "WGSL",
    extensions: &["wgsl", "wesl"],
    collector: Collector::Wgsl,
    anchors: Anchors::Native,
    case_sensitive: false,
    exports: false,
    facts: Facts::Artifact,
};
