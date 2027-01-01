use std::sync::OnceLock;

use archlens_types::{Config, EngineSnapshot};
use icu_collator::{Collator, CollatorBorrowed, CollatorPreferences, options::CollatorOptions};
use sha2::{Digest, Sha256};

mod capture;
mod selection;
#[cfg(test)]
mod tests;

pub use capture::to_engine_snapshot;
pub use selection::{
    DEFAULT_EXCLUDE, DEFAULT_GENERATED, DEFAULT_TESTS, EXCLUDED_DIRECTORIES, glob_match,
    is_config_file, is_excluded_directory, matches_any, matches_any_str, path_excluded,
    path_selected,
};

// @topic sha256-hashing
pub fn sha256_hex(bytes: impl AsRef<[u8]>) -> String {
    let mut h = Sha256::new();
    h.update(bytes.as_ref());
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// Multi-level Unicode collation matching Node's default `String.prototype.localeCompare`
/// (`en-US` / CLDR root, `Strength::Tertiary` = `"variant"`, `AlternateHandling::NonIgnorable`).
pub fn js_locale_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    static COLLATOR: OnceLock<CollatorBorrowed<'static>> = OnceLock::new();
    let collator = COLLATOR.get_or_init(|| {
        Collator::try_new(CollatorPreferences::default(), CollatorOptions::default())
            .expect("compiled icu_collator root data")
    });
    collator.compare(a, b)
}

/// The order of JavaScript's `<` and of `.sort()` without a comparator: by UTF-16 units.
pub fn js_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

pub use js_cmp as utf16_cmp;

// @topic ts-compiler-adapter
/// Mirror `src/core/engine-snapshot.ts:resolveSnapshotTsconfig`.
pub fn resolve_snapshot_tsconfig(
    snapshot: &EngineSnapshot,
    config: &Config,
) -> (Option<String>, bool) {
    if let Some(explicit) = config.tsconfig.as_ref().or(config.project.as_ref()) {
        let captured = snapshot.files.contains_key(explicit);
        return (Some(explicit.clone()), captured);
    }
    if snapshot.files.contains_key("tsconfig.json") {
        return (Some("tsconfig.json".to_string()), true);
    }
    if snapshot.files.contains_key("jsconfig.json") {
        return (Some("jsconfig.json".to_string()), true);
    }
    (None, false)
}

// @topic ts-compiler-adapter
/// Mirror `src/core/engine-snapshot.ts:discoverNestedTsconfigs`.
pub fn discover_nested_tsconfigs<'a>(paths: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut found: Vec<String> = paths
        .into_iter()
        .filter(|p| {
            p.ends_with("/tsconfig.json")
                && !p.starts_with("node_modules/")
                && !p.contains("/node_modules/")
        })
        .map(|s| s.to_string())
        .collect();
    found.sort_by(|a, b| js_cmp(a, b));
    found
}
