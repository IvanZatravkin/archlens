use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet},
    rc::Rc,
};

use archlens_report::engine_anchor::TypeScriptOutputCache;
use archlens_store::cache::{CacheRunStats, read_cached_store, write_cached_store};
use archlens_types::graph::{ProviderOutput, ValueIndex};
use archlens_types::languages::COMPILER_PROVIDER;
use archlens_types::snapshot::EngineSnapshot;
use archlens_types::ts_types::{EngineLimit, ImportGap};
use serde::{Deserialize, Serialize};

use super::super::cache::ReportCache;

type Stats = Rc<RefCell<CacheRunStats>>;

pub(super) fn create(
    cache: &ReportCache,
    bundle_key: Option<&str>,
    tsconfig: Option<&str>,
    allowed: bool,
) -> (Option<Rc<TypeScriptOutputCache>>, Stats) {
    let stats = Rc::new(RefCell::new(CacheRunStats::default()));
    let Some(bundle_key) = bundle_key.filter(|key| !key.is_empty()) else {
        return (None, stats);
    };
    if !allowed || !cache.layout.enabled {
        return (None, stats);
    }
    let layout = cache.layout.clone();
    let producer = layout.producer.label.clone();
    let bundle_key = bundle_key.to_string();
    let tsconfig = tsconfig.map(str::to_string);
    let run_stats = Rc::clone(&stats);
    let callback: Rc<TypeScriptOutputCache> = Rc::new(move |snapshot, collect| {
        if snapshot.fingerprint.is_empty() {
            return collect();
        }
        let key = cache_key(&bundle_key, snapshot, tsconfig.as_deref(), &producer);
        let stored = {
            let mut stats = run_stats.borrow_mut();
            read_cached_store::<StoredProviderOutput>(&layout, &key, Some(&mut stats))
        };
        if let Some(stored) = stored {
            if let Some(output) = stored.into_output(&key) {
                return output;
            }
            reject_hit(&layout, &key, &mut run_stats.borrow_mut());
        }
        let output = collect();
        if cacheable(&output) {
            let stored = StoredProviderOutput::from(output, &key);
            let mut stats = run_stats.borrow_mut();
            let write = write_cached_store(&layout, &key, &stored, Some(&mut stats));
            if let Err(error) = write {
                crate::print_error_line(&format!(
                    "Warning: could not write TypeScript provider cache: {error}"
                ));
            }
            return stored
                .into_output(&key)
                .expect("fresh provider output is valid");
        }
        output
    });
    (Some(callback), stats)
}

pub(super) fn merge_stats(cache: &mut ReportCache, stats: Stats) {
    let stats = std::mem::take(&mut *stats.borrow_mut());
    cache.stats.store_hits += stats.store_hits;
    cache.stats.store_misses += stats.store_misses;
    cache.stats.store_writes += stats.store_writes;
    cache
        .stats
        .active_store_files
        .extend(stats.active_store_files);
}

fn cache_key(
    bundle: &str,
    snapshot: &EngineSnapshot,
    tsconfig: Option<&str>,
    producer: &str,
) -> String {
    let source = format!(
        "report-ts-provider/2\0{bundle}\0{}\0{}\0head\0{producer}",
        snapshot.fingerprint,
        tsconfig.unwrap_or_default()
    );
    archlens_engine::sha256_hex(source.as_bytes())
}

fn cacheable(output: &ProviderOutput) -> bool {
    output.provider == COMPILER_PROVIDER
        && !output.collected.is_empty()
        && output.values.is_empty()
        && output.wgsl.is_none()
        && output
            .limit_families
            .keys()
            .chain(output.limit_scopes.keys())
            .all(|index| *index < output.limits.len())
}

fn reject_hit(layout: &archlens_store::cache::CacheLayout, key: &str, stats: &mut CacheRunStats) {
    stats.store_hits = stats.store_hits.saturating_sub(1);
    stats.store_misses += 1;
    if let Some(dir) = &layout.engine_dir {
        stats
            .active_store_files
            .remove(&dir.join(format!("{key}.alst.zst")));
    }
}

#[derive(Deserialize, Serialize)]
struct StoredProviderOutput {
    key: String,
    provider: String,
    entities: Vec<archlens_types::ts_types::EngineEntity>,
    relations: Vec<archlens_types::ts_types::EngineRelation>,
    limits: Vec<EngineLimit>,
    limit_families: BTreeMap<usize, Vec<String>>,
    limit_scopes: BTreeMap<usize, archlens_types::graph::LimitScope>,
    import_gaps: BTreeMap<usize, ImportGap>,
    uncertain_import_sites: BTreeMap<String, archlens_types::ts_types::UncertainImportSite>,
    collected: BTreeSet<String>,
    source_globs: Vec<String>,
    excluded_directories: Vec<String>,
    universe: Vec<String>,
    source_tree: Option<archlens_types::graph::SourceTreeFacts>,
}

impl StoredProviderOutput {
    fn from(output: ProviderOutput, key: &str) -> Self {
        let mut limits = output.limits;
        let import_gaps = limits
            .iter_mut()
            .enumerate()
            .filter_map(|(index, limit)| limit.import_gap.take().map(|gap| (index, gap)))
            .collect();
        Self {
            key: key.to_string(),
            provider: output.provider,
            entities: output.entities,
            relations: output.relations,
            limits,
            limit_families: output.limit_families,
            limit_scopes: output.limit_scopes,
            import_gaps,
            uncertain_import_sites: output.uncertain_import_sites,
            collected: output.collected,
            source_globs: output.source_globs,
            excluded_directories: output.excluded_directories,
            universe: output.universe,
            source_tree: output.source_tree,
        }
    }

    fn into_output(mut self, expected_key: &str) -> Option<ProviderOutput> {
        if self.key != expected_key
            || self.provider != COMPILER_PROVIDER
            || self.collected.is_empty()
            || self
                .limit_families
                .keys()
                .chain(self.limit_scopes.keys())
                .chain(self.import_gaps.keys())
                .any(|index| *index >= self.limits.len())
        {
            return None;
        }
        for (index, gap) in self.import_gaps {
            self.limits[index].import_gap = Some(gap);
        }
        Some(ProviderOutput {
            provider: self.provider,
            entities: self.entities,
            relations: self.relations,
            limits: self.limits,
            limit_families: self.limit_families,
            limit_scopes: self.limit_scopes,
            uncertain_import_sites: self.uncertain_import_sites,
            collected: self.collected,
            source_globs: self.source_globs,
            excluded_directories: self.excluded_directories,
            universe: self.universe,
            source_tree: self.source_tree,
            values: ValueIndex::default(),
            wgsl: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_a_store_with_another_embedded_key() {
        let output = ProviderOutput {
            provider: COMPILER_PROVIDER.to_string(),
            collected: BTreeSet::from(["a.ts".to_string()]),
            ..ProviderOutput::default()
        };
        let stored = StoredProviderOutput::from(output, "head-one");
        let bytes = serde_json::to_vec(&stored).unwrap();
        let restored: StoredProviderOutput = serde_json::from_slice(&bytes).unwrap();
        assert!(restored.into_output("head-two").is_none());

        let layout = archlens_store::cache::resolve_cache_layout(
            crate::analysis::producer(),
            None,
            true,
            None,
            None,
        )
        .unwrap();
        let mut stats = CacheRunStats {
            store_hits: 1,
            ..CacheRunStats::default()
        };
        reject_hit(&layout, "head-two", &mut stats);
        assert_eq!((stats.store_hits, stats.store_misses), (0, 1));
    }
}
