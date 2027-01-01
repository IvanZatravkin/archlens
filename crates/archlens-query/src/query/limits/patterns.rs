use archlens_engine::snapshot::is_excluded_directory;
use archlens_types::languages::all_source_extensions;

use super::super::schema::{QueryError, glob};
use super::super::store::Store;

fn expand_brace_once(pattern: &str) -> Vec<String> {
    let Some(open) = pattern.find('{') else {
        return vec![pattern.into()];
    };
    let Some(close) = pattern[open..].find('}').map(|at| at + open) else {
        return vec![pattern.into()];
    };
    pattern[open + 1..close]
        .split(',')
        .map(|choice| format!("{}{choice}{}", &pattern[..open], &pattern[close + 1..]))
        .collect()
}

/// `None` when the alternations are too complex or unbalanced to disprove safely.
fn expand_braces(pattern: &str) -> Option<Vec<String>> {
    let mut results = vec![pattern.to_string()];
    for _ in 0..4 {
        if !results.iter().any(|r| r.contains('{')) {
            break;
        }
        results = results.iter().flat_map(|r| expand_brace_once(r)).collect();
        if results.len() > 64 {
            return None;
        }
    }
    (!results.iter().any(|r| r.contains('{'))).then_some(results)
}

fn expanded(pattern: &str) -> Vec<String> {
    expand_braces(pattern).unwrap_or_else(|| vec![pattern.into()])
}

fn literal_prefix(pattern: &str) -> String {
    let segments: Vec<&str> = pattern.split('/').collect();
    segments[..segments.len() - 1]
        .iter()
        .take_while(|segment| !segment.contains(['?', '*', '{']))
        .copied()
        .collect::<Vec<_>>()
        .join("/")
}

/// Literal directory prefixes can disprove overlap only when their paths are disjoint.
fn directory_could_match(
    directory: &str,
    excluded: &[String],
    query: &str,
    source: Option<&str>,
) -> bool {
    let omitted = if directory == "." {
        ""
    } else {
        directory.trim_end_matches('/')
    };
    let prefix = literal_prefix(query);
    let source_prefix = source.map(literal_prefix).unwrap_or_default();
    if [omitted, &prefix, &source_prefix]
        .iter()
        .any(|d| !d.is_empty() && is_excluded_directory(d, excluded))
    {
        return false;
    }
    let overlap = |left: &str, right: &str| {
        left.is_empty()
            || right.is_empty()
            || is_excluded_directory(left, &[right])
            || is_excluded_directory(right, &[left])
    };
    overlap(omitted, &prefix)
        && overlap(omitted, &source_prefix)
        && overlap(&prefix, &source_prefix)
}

pub(super) fn provider_globs(store: &Store<'_>, provider: &str) -> Vec<String> {
    store.coverage(provider).map_or_else(
        || {
            all_source_extensions()
                .iter()
                .map(|extension| format!("**/*.{extension}"))
                .collect()
        },
        |coverage| coverage.source_globs.clone(),
    )
}

pub(super) fn provider_exclusions<'a>(store: &Store<'a>, provider: &str) -> &'a [String] {
    store
        .coverage(provider)
        .map_or(&[], |coverage| coverage.excluded_directories.as_slice())
}

pub(super) fn could_contain_source(
    store: &Store<'_>,
    directory: &str,
    provider: &str,
    queries: Option<&[String]>,
) -> bool {
    let excluded = provider_exclusions(store, provider);
    let sources = provider_globs(store, provider);
    let matches = |query: &str| {
        sources
            .iter()
            .any(|source| directory_could_match(directory, excluded, query, Some(source)))
    };
    queries.map_or_else(
        || matches("**/*"),
        |queries| queries.iter().any(|query| matches(query)),
    )
}

/// The trailing `.ext` of a pattern.
fn literal_extension(pattern: &str) -> Option<&str> {
    let (_, extension) = pattern.rsplit_once('.')?;
    (!extension.is_empty() && extension.bytes().all(|b| b.is_ascii_alphanumeric()))
        .then_some(extension)
}

pub(super) fn provider_could_match(
    store: &Store<'_>,
    provider: &str,
    query: &str,
) -> Result<bool, QueryError> {
    let excluded = provider_exclusions(store, provider);
    let sources: Vec<String> = provider_globs(store, provider)
        .iter()
        .flat_map(|g| expanded(g))
        .collect();
    for query in expanded(query) {
        for source in &sources {
            if !directory_could_match(&literal_prefix(source), excluded, &query, None) {
                continue;
            }
            let found = if query.contains(['*', '?', '{']) {
                match (literal_extension(&query), literal_extension(source)) {
                    (Some(wanted), Some(had)) => {
                        glob(&format!("**/*.{had}"))?.is_match(&format!("__probe__.{wanted}"))
                    }
                    _ => true,
                }
            } else {
                glob(source)?.is_match(&query)
            };
            if found {
                return Ok(true);
            }
        }
    }
    Ok(false)
}
