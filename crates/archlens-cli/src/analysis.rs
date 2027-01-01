//! One analysis of a repository revision, as `analyze` in `src/core/analyze.ts` gives it over
//! the files `readGit` returns, with an optional disk cache.

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Instant;

use archlens_core::js::locale_compare;
use archlens_core::util::{assert_path, is_config, is_source};
use archlens_core::{Analysis, build_analysis};
use archlens_engine::{resolve_snapshot_tsconfig, sha256_hex, to_engine_snapshot};
use archlens_lang_ts::{collect_typescript_evidence_compact, to_ts_program_input};
use archlens_store::{
    CacheLayout, ProducerIdentity, check_cache_subdir, read_cached_store, read_git,
    resolve_cache_root, resolve_revision, write_cached_store,
};
use archlens_tsrs::TsProgram;
use archlens_types::{Config, Snapshot};

// @topic [git-revision-capture, ts-compiler-adapter]
pub struct RevisionAnalysis {
    /// Nodes, edges and files are in `localeCompare` order.
    pub analysis: Analysis,
    /// The captured sources and compiler configuration.
    pub files: BTreeMap<String, String>,
}

// @topic [git-revision-capture, ts-compiler-adapter]
pub fn analyze_revision(
    repo: &Path,
    rev: &str,
    config: &Config,
    cache_dir: Option<&Path>,
) -> Result<RevisionAnalysis, String> {
    let revision = resolve_revision(repo, rev).map_err(|e| e.to_string())?;
    let mut snapshot = read_git(repo, &revision, config).map_err(|e| e.to_string())?;
    // `read_git` also captures Cargo manifests, which the TypeScript analysis never sees.
    snapshot
        .files
        .retain(|path, _| is_source(path) || is_config(path));

    let cache = match cache_dir {
        Some(dir) => {
            let layout = cache_layout(dir);
            if let Some(warning) = &layout.warning {
                crate::print_error_line(warning);
            }
            layout
                .enabled
                .then_some((layout, cache_key(&snapshot, config)?))
        }
        None => None,
    };
    if let Some((layout, key)) = &cache
        && let Some(analysis) = read_cached_store(layout, key, None)
    {
        return Ok(RevisionAnalysis {
            analysis,
            files: snapshot.files,
        });
    }

    let analysis = analyze(&snapshot, config)?;
    if let Some((layout, key)) = &cache {
        write_cached_store(layout, key, &analysis, None).map_err(|e| e.to_string())?;
    }
    Ok(RevisionAnalysis {
        analysis,
        files: snapshot.files,
    })
}

pub(crate) fn producer() -> ProducerIdentity {
    ProducerIdentity::from_source_hash(
        env!("ARCHLENS_SOURCE_SHA256"),
        &archlens_tsrs::producer_identity(),
    )
}

/// The cache lies where the user points it, inside the analysed repository too, so no root is
/// excluded. Refuses symlinked or non-directory segments below the cache root.
fn cache_layout(dir: &Path) -> CacheLayout {
    let producer = producer();
    let root = match resolve_cache_root(dir) {
        Ok(root) => root,
        Err(err) => {
            return CacheLayout {
                enabled: false,
                cache_root: None,
                content_id: producer.content_id.clone(),
                engine_dir: None,
                bundle_dir: None,
                producer,
                exclude_roots: Vec::new(),
                warning: Some(format!(
                    "Warning: cannot resolve cache root: {err}; skipping cache."
                )),
            };
        }
    };
    let engine_dir = root.join("engine-store").join(&producer.content_id);
    if let Err(err) = check_cache_subdir(&root, &engine_dir) {
        return CacheLayout {
            enabled: false,
            cache_root: Some(root),
            content_id: producer.content_id.clone(),
            engine_dir: None,
            bundle_dir: None,
            producer,
            exclude_roots: Vec::new(),
            warning: Some(format!("Warning: {err}; skipping cache.")),
        };
    }
    CacheLayout {
        enabled: true,
        cache_root: Some(root),
        content_id: producer.content_id.clone(),
        engine_dir: Some(engine_dir),
        bundle_dir: None,
        producer,
        exclude_roots: Vec::new(),
        warning: None,
    }
}

/// Covers the config too: rules, test globs and the like change the result of the same files.
fn cache_key(snapshot: &Snapshot, config: &Config) -> Result<String, String> {
    let identity = serde_json::to_string(&(
        &snapshot.files,
        &snapshot.scope,
        &snapshot.scope_note,
        &snapshot.inventory,
        config,
    ))
    .map_err(|e| e.to_string())?;
    Ok(format!("analysis-{}", &sha256_hex(&identity)[..32]))
}

fn analyze(snapshot: &Snapshot, config: &Config) -> Result<Analysis, String> {
    let started = Instant::now();
    snapshot
        .files
        .keys()
        .try_for_each(|path| assert_path(path))?;
    let engine_snapshot = to_engine_snapshot(snapshot, config);
    if let Some(explicit) = config.tsconfig.as_deref().or(config.project.as_deref()) {
        assert_path(explicit)?;
    }
    let (tsconfig, captured) = resolve_snapshot_tsconfig(&engine_snapshot, config);
    if let Some(project) = config.project.as_deref()
        && !captured
    {
        return Err(format!("Project config not present in snapshot: {project}"));
    }

    let input = to_ts_program_input(&engine_snapshot, tsconfig.filter(|_| captured), true);
    let program = TsProgram::open(&input).map_err(|e| e.to_string())?;
    drop(input);
    let diagnostics = program.all_diagnostics();
    let base_url = program.base_url_compatibility().map(str::to_string);
    let limits = program.resolution_limits();
    let mut analysis = program.with_session(|session| {
        let collected = collect_typescript_evidence_compact(
            session,
            &engine_snapshot,
            diagnostics,
            base_url,
            limits,
        )?;
        Ok::<_, String>(build_analysis(
            &collected.evidence,
            snapshot,
            &engine_snapshot,
            config,
            started,
        ))
    })?;

    // The TypeScript analysis orders these by `localeCompare`; ties in the summaries follow it.
    analysis.nodes.sort_by(|a, b| locale_compare(&a.id, &b.id));
    analysis.edges.sort_by(|a, b| locale_compare(&a.id, &b.id));
    analysis
        .files
        .sort_by(|a, b| locale_compare(&a.path, &b.path));
    Ok(analysis)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_changed_config_misses_the_cache() {
        let snapshot = Snapshot::default();
        let narrowed = Config {
            tests: Some(vec!["spec/**".to_string()]),
            ..Config::default()
        };
        assert_ne!(
            cache_key(&snapshot, &Config::default()).unwrap(),
            cache_key(&snapshot, &narrowed).unwrap()
        );
    }

    #[cfg(unix)]
    #[test]
    fn linked_engine_store_is_skipped_by_analyze_revision() {
        use std::process::Command;

        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let cache = tmp.path().join("cache");
        let outside = tmp.path().join("outside");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(repo.join("main.ts"), "export const x = 1;\n").unwrap();
        for args in [
            vec!["init", "-q"],
            vec!["add", "main.ts"],
            vec![
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "commit",
                "-qm",
                "init",
            ],
        ] {
            let status = Command::new("git")
                .arg("-C")
                .arg(&repo)
                .args(args)
                .status()
                .unwrap();
            assert!(status.success());
        }
        std::os::unix::fs::symlink(&outside, cache.join("engine-store")).unwrap();

        let analyzed = analyze_revision(&repo, "HEAD", &Config::default(), Some(&cache)).unwrap();
        assert!(analyzed.files.contains_key("main.ts"));
        assert_eq!(
            std::fs::read_dir(&outside).unwrap().count(),
            0,
            "analyze_revision must not write through a linked engine-store"
        );
    }
}
