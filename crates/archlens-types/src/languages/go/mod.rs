use super::{Anchors, Collector, Facts, Flags, Spec};

pub(super) const SPEC: Spec = Spec {
    display_name: "Go",
    extensions: &["go"],
    collector: Collector::TreeSitter,
    anchors: Anchors::Symbols,
    case_sensitive: false,
    exports: true,
    facts: Facts::Note("Go: symbol anchors are name-only; call arrows are not checked"),
};

pub(super) static TABLE: Flags = Flags {
    package_prefix: true,
    bare_calls_ambiguous: false,
};
