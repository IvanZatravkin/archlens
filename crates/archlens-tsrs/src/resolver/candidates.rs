use std::collections::HashSet;

use serde_json::Value;
use tsrs_core::{CompilerOptions, P};
use tsrs_module::ResolvedModule;

use super::specifiers::{is_within, relative_from};
use crate::config::posix_resolve;

#[derive(Clone, Debug)]
pub(super) struct WorkspacePackageMeta {
    pub(super) dir_abs: String,
    pub(super) manifest: Value,
    pub(super) options: CompilerOptions,
}

pub(super) fn entry_candidates(
    directory: &str,
    pkg: &WorkspacePackageMeta,
    subpath: &str,
) -> Vec<String> {
    if !subpath.is_empty() {
        return vec![format!(".{subpath}")];
    }
    let mut candidates = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |c: String| {
        if seen.insert(c.clone()) {
            candidates.push(c);
        }
    };
    let root_dir = if pkg.options.root_dir.is_empty() {
        None
    } else {
        Some(posix_resolve(directory, &pkg.options.root_dir))
    };
    let out_dir = if pkg.options.out_dir.is_empty() {
        None
    } else {
        Some(posix_resolve(directory, &pkg.options.out_dir))
    };
    let decl_dir = if pkg.options.declaration_dir.is_empty() {
        None
    } else {
        Some(posix_resolve(directory, &pkg.options.declaration_dir))
    };

    for field in ["types", "typings", "module", "main"] {
        let Some(entry) = pkg.manifest.get(field).and_then(|v| v.as_str()) else {
            continue;
        };
        if entry.is_empty() {
            continue;
        }
        let target = posix_resolve(directory, entry);
        if !is_within(directory, &target) {
            continue;
        }
        let build_dir = [out_dir.as_deref(), decl_dir.as_deref()]
            .into_iter()
            .flatten()
            .find(|b| is_within(b, &target));
        if let (Some(build), Some(rd)) = (build_dir, root_dir.as_deref()) {
            let rel_to_build = relative_from(build, &target);
            let source = posix_resolve(rd, &rel_to_build);
            if is_within(directory, &source) {
                push(format!("./{}", relative_from(directory, &source)));
            }
        }
        push(format!("./{}", relative_from(directory, &target)));
    }
    push("./index".to_string());
    candidates
}

pub(super) fn candidate_files(abs: &str) -> Vec<String> {
    let suffixes = [".ts", ".tsx", ".d.ts", ".js", ".jsx", ".json"];
    let mut variants = Vec::new();
    let bytes = abs.as_bytes();
    let stem = if bytes.len() >= 3 && bytes[bytes.len() - 3..].eq_ignore_ascii_case(b".js") {
        Some(&abs[..abs.len() - 3])
    } else if bytes.len() >= 4 && bytes[bytes.len() - 4..].eq_ignore_ascii_case(b".jsx") {
        Some(&abs[..abs.len() - 4])
    } else {
        None
    };
    if let Some(stem) = stem {
        for ext in [".ts", ".tsx", ".d.ts"] {
            variants.push(format!("{stem}{ext}"));
        }
    }
    if bytes.len() >= 4
        && (bytes[bytes.len() - 4..].eq_ignore_ascii_case(b".mjs")
            || bytes[bytes.len() - 4..].eq_ignore_ascii_case(b".cjs"))
    {
        let mut s = abs[..abs.len() - 2].to_string();
        s.push_str("ts");
        variants.push(s);
    }
    variants.push(abs.to_string());
    for s in suffixes {
        variants.push(format!("{abs}{s}"));
    }
    for s in suffixes {
        variants.push(format!("{abs}/index{s}"));
    }
    variants
}

pub(super) fn mapped_paths(options: &CompilerOptions, name: &str) -> Option<(String, Vec<String>)> {
    let paths = options.paths.as_ref()?;
    if let Some(Some(targets)) = paths.get(name) {
        return Some((name.to_string(), targets.clone()));
    }
    let mut best: Option<(&String, usize, &Vec<String>)> = None;
    for (key, val) in paths.iter() {
        let Some(targets) = val.as_ref() else {
            continue;
        };
        let Some(star) = key.find('*') else {
            continue;
        };
        let prefix = &key[..star];
        let suffix = &key[star + 1..];
        if name.len() >= key.len() - 1
            && name.starts_with(prefix)
            && name.ends_with(suffix)
            && best.is_none_or(|(_, best_star, _)| star > best_star)
        {
            best = Some((key, star, targets));
        }
    }
    let (pattern, star, targets) = best?;
    let suffix_len = pattern.len() - star - 1;
    let matched = &name[star..name.len() - suffix_len];
    let resolved = targets
        .iter()
        .map(|t| t.replacen('*', matched, 1))
        .collect();
    Some((pattern.clone(), resolved))
}

pub(super) fn is_code_ext(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [".ts", ".tsx", ".cts", ".mts", ".js", ".jsx", ".cjs", ".mjs"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

/// What a lookup of ours found, handed over as TypeScript hands over its static entries: the checker
/// then reads no extension from the import. It panics on an import that doesn't carry the one our
/// lookup ended in.
pub(super) fn as_static_entry(found: P<ResolvedModule>) -> P<ResolvedModule> {
    let mut entry = (*found).clone();
    entry.is_custom_resolution = true;
    entry.resolved_using_ts_extension = false;
    P::new(entry)
}
