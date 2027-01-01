//! Gap reporting and reserved dimension filtering for `code-tags`.

use archlens_types::graph::ProviderOutput;
use archlens_types::languages::{Collector, language_by_id};

use super::lex::{self, TagLanguage};
use super::{ALL_FAMILIES, Capture, gap};

/// Summary attribute keys that custom tag dimensions must never overwrite.
pub const RESERVED_TAG_DIMENSIONS: &[&str] = &[
    "features",
    "topics",
    "fileFeatures",
    "fileTopics",
    "tagCount",
    "taggedDeclarations",
    "language",
    "joinKey",
];

pub(super) fn filter_reserved_dimensions(
    raw: Option<&[String]>,
    output: &mut ProviderOutput,
) -> Option<Vec<String>> {
    raw.map(|dims| {
        dims.iter()
            .filter(|dim| {
                if RESERVED_TAG_DIMENSIONS.contains(&dim.as_str()) {
                    let detail = format!(
                        "Ignored reserved tag dimension '{dim}'; summary attribute names cannot be overridden."
                    );
                    gap(output, ALL_FAMILIES, None, None, detail);
                    false
                } else {
                    true
                }
            })
            .cloned()
            .collect()
    })
}

pub(super) fn report_uncaptured_sources(capture: &Capture<'_>, output: &mut ProviderOutput) {
    for entry in &capture.head.uncaptured {
        if entry.kind != "directory"
            && entry.reason != "dependency-or-vcs-directory"
            && lex::language_for_path(&entry.path).is_some()
        {
            let detail = format!(
                "Uncaptured source file {} ({}); code tags were not read.",
                entry.path, entry.reason
            );
            gap(output, ALL_FAMILIES, Some(&entry.path), None, detail);
        }
    }
}

pub(super) fn report_missing_providers(
    capture: &Capture<'_>,
    (saw_ts, saw_rs, saw_wgsl): (bool, bool, bool),
    output: &mut ProviderOutput,
) {
    let has_decl = |collector: Collector| {
        capture.code.iter().any(|p| {
            language_by_id(&p.provider).map(|e| e.collector) == Some(collector)
                && p.collected.contains("declaration")
        })
    };
    for (seen, lang, collector) in [
        (saw_ts, TagLanguage::TypeScript, Collector::TypeScript),
        (saw_rs, TagLanguage::Rust, Collector::Rust),
        (saw_wgsl, TagLanguage::Wgsl, Collector::Wgsl),
    ] {
        if seen && !has_decl(collector) {
            let name = lang.as_str();
            let detail = format!(
                "{name} declarations were not collected; code tags in {name} files could not attach."
            );
            gap(output, ALL_FAMILIES, None, None, detail);
        }
    }
}

fn affects_tag_targets(p: &ProviderOutput, idx: usize) -> bool {
    let Some(fams) = p.limit_families.get(&idx) else {
        return true;
    };
    fams.is_empty()
        || fams
            .iter()
            .any(|f| matches!(f.as_str(), "declaration" | "module" | "member"))
}

pub(super) fn report_provider_limits(
    capture: &Capture<'_>,
    (saw_ts, saw_rs, saw_wgsl): (bool, bool, bool),
    output: &mut ProviderOutput,
) {
    let seen = |collector: Collector| match collector {
        Collector::TypeScript => saw_ts,
        Collector::Rust => saw_rs,
        Collector::Wgsl => saw_wgsl,
        _ => false,
    };
    for p in capture.code {
        let collector = language_by_id(&p.provider).map(|e| e.collector);
        for (idx, lim) in p.limits.iter().enumerate() {
            let relevant = lim.kind == "parse-error"
                || (lim.kind == "not-collected" && affects_tag_targets(p, idx));
            if !relevant {
                continue;
            }
            let file = lim
                .location
                .as_ref()
                .map(|l| l.file.as_str())
                .filter(|f| !f.is_empty());
            if let Some(file) = file {
                if capture.head.files.contains_key(file) && lex::language_for_path(file).is_some() {
                    let detail = format!(
                        "{} provider {} for {file}: {}",
                        p.provider, lim.kind, lim.detail
                    );
                    gap(output, ALL_FAMILIES, Some(file), None, detail);
                }
            } else if collector.is_some_and(seen) {
                let detail = format!("{} provider {}: {}", p.provider, lim.kind, lim.detail);
                gap(output, ALL_FAMILIES, None, None, detail);
            }
        }
    }
}
