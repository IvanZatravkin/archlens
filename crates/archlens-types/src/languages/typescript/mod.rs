use super::{Anchors, Collector, Facts, Spec};

pub(super) const SPEC: Spec = Spec {
    display_name: "TypeScript",
    extensions: &["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"],
    collector: Collector::TypeScript,
    anchors: Anchors::Compiler {
        declarations: &[".d.ts", ".d.mts", ".d.cts"],
    },
    case_sensitive: true,
    exports: true,
    facts: Facts::Artifact,
};
