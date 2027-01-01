use super::{Anchors, Collector, Facts, Flags, Spec};

pub(super) const SPEC: Spec = Spec {
    display_name: "Ruby",
    extensions: &["rb"],
    collector: Collector::TreeSitter,
    anchors: Anchors::Symbols,
    case_sensitive: false,
    exports: false,
    facts: Facts::Note("Ruby: symbol anchors are name-only; call arrows are not checked"),
};

pub(super) static TABLE: Flags = Flags {
    package_prefix: false,
    bare_calls_ambiguous: true,
};
