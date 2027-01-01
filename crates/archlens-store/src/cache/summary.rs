use std::io::Write;

use archlens_core::js::to_fixed;

use super::layout::{CacheLayout, CacheRunStats};
use super::prune::summary_totals;

// @topic disk-cache-envelope
/// The single stderr line a caching run ends with.
pub fn format_cache_summary(layout: &CacheLayout, stats: &CacheRunStats) -> String {
    let root = layout.cache_root.as_ref();
    let totals = stats.pruned.clone().unwrap_or_else(|| {
        let (totals, error) =
            summary_totals(root.filter(|_| layout.enabled).map(|root| root.as_path()));
        if let Some(error) = error {
            let _ = writeln!(std::io::stderr(), "Warning: cache cleanup failed: {error}");
        }
        totals
    });
    let pruned = totals.pruned_stores + totals.pruned_bundles;
    let suffix = if pruned > 0 {
        format!(", pruned {pruned}")
    } else {
        String::new()
    };
    format!(
        "Cache: {} ({} stores, {} bundles, {} MB{suffix})",
        root.map_or_else(|| "disabled".to_string(), |root| root.display().to_string()),
        totals.engine_count,
        totals.bundle_count,
        to_fixed(totals.total_bytes as f64 / (1024.0 * 1024.0), 1)
    )
}
