use std::sync::LazyLock;

use archlens_types::languages::anchor_language;
use archlens_types::ts_types::EngineLimit;
use indexmap::IndexSet;
use regex::Regex;

use super::index::{CallSideIndex, limit_file};
use super::verdict::{ArrowCallCheckResult, unchecked};

pub(super) struct AnchorLimitHit {
    reason: &'static str,
    detail: String,
    limit_kind: Option<String>,
}

impl AnchorLimitHit {
    pub(super) fn reason(&self) -> &'static str {
        self.reason
    }

    pub(super) fn detail(&self) -> &str {
        &self.detail
    }

    fn of(reason: &'static str, limit: &EngineLimit) -> Self {
        Self {
            reason,
            detail: limit.detail.clone(),
            limit_kind: Some(limit.kind.clone()),
        }
    }

    fn uncaptured(file: &str) -> Self {
        Self {
            reason: "uncaptured",
            detail: format!("{file} was uncaptured"),
            limit_kind: Some("uncaptured".to_string()),
        }
    }

    fn no_module(provider: &str, file: &str) -> Self {
        Self {
            reason: "no-provider",
            detail: format!("no {provider} provider module for {file}"),
            limit_kind: None,
        }
    }
}

pub(super) fn file_matches_language(file: &str, language: &str) -> bool {
    anchor_language(file).is_some_and(|entry| entry.id == language)
}

pub(super) fn check_provider_limits(
    relevant_files: &IndexSet<&str>,
    anchor_files: &IndexSet<&str>,
    provider: &str,
    index: &CallSideIndex<'_>,
) -> Option<AnchorLimitHit> {
    if let Some(file) = relevant_files
        .iter()
        .find(|file| index.uncaptured_files.contains(**file))
    {
        return Some(AnchorLimitHit::uncaptured(file));
    }

    let provider_limits = index
        .limits_by_provider
        .get(provider)
        .map(Vec::as_slice)
        .unwrap_or_default();
    for limit in provider_limits {
        if limit.kind == "not-collected" && limit_file(limit).is_none() {
            return Some(AnchorLimitHit::of("no-provider", limit));
        }
    }

    for file in relevant_files {
        for limit in index.limits_by_file.get(*file).into_iter().flatten() {
            if limit.kind == "parse-error" {
                return Some(AnchorLimitHit::of("parse-error", limit));
            }
            if limit.kind == "not-collected" && limit.provider == provider {
                return Some(AnchorLimitHit::of("no-provider", limit));
            }
        }
    }

    for limit in provider_limits {
        if limit.kind == "parse-error" && limit_file(limit).is_none() {
            return Some(AnchorLimitHit::of("parse-error", limit));
        }
    }

    anchor_files
        .iter()
        .find(|file| {
            file_matches_language(file, provider) && !index.modules_by_file.contains_key(**file)
        })
        .map(|file| AnchorLimitHit::no_module(provider, file))
}

pub(super) fn check_anchor_file_integrity(
    anchor_files: &IndexSet<&str>,
    provider: &str,
    index: &CallSideIndex<'_>,
) -> Option<AnchorLimitHit> {
    if let Some(file) = anchor_files
        .iter()
        .find(|file| index.uncaptured_files.contains(**file))
    {
        return Some(AnchorLimitHit::uncaptured(file));
    }

    for limit in index.limits_by_provider.get(provider).into_iter().flatten() {
        if limit_file(limit).is_none() {
            if limit.kind == "not-collected" {
                return Some(AnchorLimitHit::of("no-provider", limit));
            }
            if limit.kind == "parse-error" {
                return Some(AnchorLimitHit::of("parse-error", limit));
            }
        }
    }

    for limit in &index.limits {
        let at_anchor = limit_file(limit).is_some_and(|file| anchor_files.contains(file));
        if limit.kind == "parse-error" && at_anchor {
            return Some(AnchorLimitHit::of("parse-error", limit));
        }
        if limit.kind == "not-collected"
            && limit.provider == provider
            && (at_anchor
                || limit
                    .target_file
                    .as_deref()
                    .is_some_and(|file| anchor_files.contains(file)))
        {
            return Some(AnchorLimitHit::of("no-provider", limit));
        }
    }

    anchor_files
        .iter()
        .find(|file| !index.modules_by_file.contains_key(**file))
        .map(|file| AnchorLimitHit::no_module(provider, file))
}

pub(super) fn file_unresolved_limit<'e>(
    files: &IndexSet<&str>,
    index: &CallSideIndex<'e>,
) -> Option<&'e EngineLimit> {
    files
        .iter()
        .flat_map(|file| index.limits_by_file.get(*file).into_iter().flatten())
        .find(|limit| {
            matches!(
                limit.kind.as_str(),
                "unresolved-import"
                    | "unresolved-use"
                    | "uncaptured"
                    | "parse-error"
                    | "not-collected"
            )
        })
        .or_else(|| {
            index
                .global_limits
                .iter()
                .find(|limit| limit.kind == "dependency-types-off")
        })
        .copied()
}

pub(super) fn unchecked_limit(hit: &AnchorLimitHit) -> ArrowCallCheckResult {
    unchecked(hit.reason, &hit.detail)
}

/// Says `not collected` where the limit's own text does not.
pub(super) fn unchecked_collection(
    hit: &AnchorLimitHit,
    treat_no_provider_as_not_collected: bool,
) -> ArrowCallCheckResult {
    static SAYS_SO: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i-u)not[- ]collected").expect("a fixed expression compiles")
    });
    let not_collected = hit.limit_kind.as_deref() == Some("not-collected")
        || (treat_no_provider_as_not_collected && hit.reason == "no-provider");
    if not_collected && !SAYS_SO.is_match(&hit.detail) {
        return unchecked(hit.reason, &format!("not collected ({})", hit.detail));
    }
    unchecked_limit(hit)
}
