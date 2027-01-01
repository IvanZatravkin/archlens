use super::{Anchors, Collector, Facts, Flags, Spec};

pub(super) const SPEC: Spec = Spec {
    display_name: "Python",
    extensions: &["py"],
    collector: Collector::TreeSitter,
    anchors: Anchors::Symbols,
    case_sensitive: false,
    exports: true,
    facts: Facts::Note("Python: call arrows are checked syntactically"),
};

pub(super) const DISPATCH: &str = "Python method dispatch cannot be statically resolved";

pub(super) static TABLE: Flags = Flags {
    package_prefix: false,
    bare_calls_ambiguous: false,
};
