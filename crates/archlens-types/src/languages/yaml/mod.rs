use super::{Anchors, Collector, Facts, Spec};

pub(super) const SPEC: Spec = Spec {
    display_name: "YAML",
    extensions: &["yaml", "yml"],
    collector: Collector::Yaml,
    anchors: Anchors::Declarations,
    case_sensitive: false,
    exports: false,
    facts: Facts::Artifact,
};
