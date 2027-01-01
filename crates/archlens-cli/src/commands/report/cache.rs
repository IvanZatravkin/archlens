use std::path::Path;

use archlens_core::{ReviewViewsData, config::UserConfig};
use archlens_store::cache::{
    BundleKeyInput, CacheLayout, CacheRunStats, bundle_cache_key, format_cache_summary,
    prune_cache, read_cached_bundle, resolve_cache_layout, touch_cached_bundle,
    write_cached_bundle, write_cached_facts,
};
use archlens_store::git::git_prefix;

use crate::analysis::producer;
use crate::args::ParsedArgs;
use crate::print_error_line;
use crate::timings::PhaseReporter;

pub(super) struct ReportCache {
    pub(super) layout: CacheLayout,
    pub(super) stats: CacheRunStats,
}

pub(super) enum Persist {
    Nothing,
    Touch(String),
    Save(String),
}

impl ReportCache {
    pub(super) fn open(args: &ParsedArgs) -> Result<Self, String> {
        let layout = resolve_cache_layout(
            producer(),
            args.value("cache").map(Path::new),
            args.flag("no-cache"),
            args.non_empty("repo").map(Path::new),
            args.non_empty("review").map(Path::new),
        )
        .map_err(|error| error.to_string())?;
        if let Some(warning) = &layout.warning {
            print_error_line(warning);
        }
        Ok(Self {
            layout,
            stats: CacheRunStats::default(),
        })
    }

    pub(super) fn bundle_key(
        &self,
        base_rev: &str,
        head_rev: &str,
        title: &str,
        args: &ParsedArgs,
        config: &UserConfig,
    ) -> Result<Option<String>, String> {
        if !self.layout.enabled {
            return Ok(None);
        }
        let repo = Path::new(args.value("repo").ok_or("Bundle cache requires --repo.")?);
        let repo_prefix = git_prefix(repo).map_err(|error| error.to_string())?;
        let input = BundleKeyInput {
            base_revision: base_rev,
            head_revision: head_rev,
            repo_prefix: &repo_prefix,
            base_supplied: args.non_empty("base").is_some(),
            config: config.written(),
            allow_revision_mismatch: args.flag("allow-revision-mismatch"),
            repo_title: title,
            inputs_path: args.value("inputs").map(Path::new),
            inputs_base_path: args.value("inputs-base").map(Path::new),
        };
        bundle_cache_key(&self.layout, &input).map_err(|error| error.to_string())
    }

    pub(super) fn write_facts(&mut self, key: &str, text: &str) {
        if let Err(error) = write_cached_facts(&self.layout, key, text, Some(&mut self.stats)) {
            print_error_line(&format!("Warning: could not write facts cache: {error}"));
        }
    }

    pub(super) fn read_bundle(
        &mut self,
        key: &str,
        phases: &mut PhaseReporter,
    ) -> Option<ReviewViewsData> {
        phases.measure("Bundle cache read", || {
            read_cached_bundle(&self.layout, key, Some(&mut self.stats))
        })
    }

    pub(super) fn persist_bundle(&mut self, persist: Persist, data: &ReviewViewsData) {
        match persist {
            Persist::Nothing => {}
            Persist::Touch(key) => {
                touch_cached_bundle(&self.layout, &key, Some(&mut self.stats));
            }
            Persist::Save(key) => {
                if let Err(error) =
                    write_cached_bundle(&self.layout, &key, data, Some(&mut self.stats))
                {
                    print_error_line(&format!("Warning: could not write bundle cache: {error}"));
                }
            }
        }
    }

    pub(super) fn finish(mut self) {
        match self.cache_summary_line() {
            Some(Ok(line)) => print_error_line(&line),
            Some(Err(error)) => {
                print_error_line(&format!("Warning: cache cleanup failed: {error}"));
            }
            None => {}
        }
    }

    fn cache_summary_line(&mut self) -> Option<Result<String, String>> {
        if !self.layout.enabled {
            return None;
        }
        if self.stats.store_writes > 0 || self.stats.bundle_writes > 0 {
            match prune_cache(&self.layout, None, None, Some(&self.stats)) {
                Ok(totals) => self.stats.pruned = Some(totals),
                Err(error) => return Some(Err(error.to_string())),
            }
        }
        Some(Ok(format_cache_summary(&self.layout, &self.stats)))
    }

    #[cfg(test)]
    pub(super) fn from_layout(layout: CacheLayout) -> Self {
        Self {
            layout,
            stats: CacheRunStats::default(),
        }
    }

    #[cfg(test)]
    pub(super) fn cache_line(&mut self) -> Option<Result<String, String>> {
        self.cache_summary_line()
    }

    #[cfg(test)]
    pub(super) fn stats_for_test(&self) -> &CacheRunStats {
        &self.stats
    }
}
