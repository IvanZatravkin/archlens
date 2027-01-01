//! Provider-level limit gaps indicating `usingFiles` may be incomplete.

use archlens_types::graph::ProviderOutput;
use archlens_types::languages::Collector;

use super::{EXPORT_INDEX, collector_of, gap};

pub(super) fn emit_provider_limit_gaps(
    code: &[ProviderOutput],
    ts_complete: bool,
    rust_complete: bool,
    unresolved_ts_rels: usize,
    output: &mut ProviderOutput,
) {
    for p in code.iter().filter(|p| p.collected.contains("declaration")) {
        let Some(collector) = collector_of(&p.provider) else {
            continue;
        };
        let (label, affected) = match collector {
            Collector::Rust if rust_complete => (
                "Rust",
                p.limits
                    .iter()
                    .filter(|l| matches!(l.kind.as_str(), "parse-error" | "unresolved-use"))
                    .count(),
            ),
            Collector::TypeScript if ts_complete => (
                "TypeScript",
                p.limits
                    .iter()
                    .filter(|l| {
                        matches!(
                            l.kind.as_str(),
                            "parse-error" | "unresolved-import" | "uncaptured" | "not-collected"
                        )
                    })
                    .count(),
            ),
            _ => continue,
        };
        if affected > 0 {
            gap(
                output,
                &[EXPORT_INDEX],
                None,
                None,
                format!(
                    "usingFiles may be incomplete: {label} provider reported {affected} parse/import limit(s)."
                ),
            );
        }
    }
    if ts_complete && unresolved_ts_rels > 0 {
        gap(
            output,
            &[EXPORT_INDEX],
            None,
            None,
            format!(
                "usingFiles may be incomplete: TypeScript reported {unresolved_ts_rels} unresolved usage relation(s)."
            ),
        );
    }
}
