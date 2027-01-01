//! Expected values are what `dist/cli/report.js` prints for the same input.

use super::{OPTIONS, cache::ReportCache, capture, check, facts, read_config, run_cli};
use crate::analysis::producer;
use crate::args::parse_args_with_positionals;
use crate::query::ReportDemand;
use crate::timings::PhaseReporter;
use archlens_core::js::to_fixed;
use archlens_report_model::doc::parse_report_file;
use archlens_report_model::model::FlowSide;
use archlens_store::cache::resolve_cache_layout;
use std::path::Path;

fn git(repo: &Path, args: &[&str]) {
    let done = crate::commands::git_command(repo, args).status().unwrap();
    assert!(done.success(), "{args:?}");
}

fn commit(repo: &Path, file: &str) {
    git(repo, &["add", file]);
    let identity = ["-c", "user.name=t", "-c", "user.email=t@t"];
    git(
        repo,
        &[&identity[..], &["commit", "-qm", "c", "--", file]].concat(),
    );
}

/// Every file below `dir` with its size.
fn files(dir: &Path) -> Vec<(std::path::PathBuf, u64)> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(dir).unwrap().map(Result::unwrap) {
        if entry.file_type().unwrap().is_dir() {
            found.extend(files(&entry.path()));
        } else {
            found.push((entry.path(), entry.metadata().unwrap().len()));
        }
    }
    found
}

fn refusal(args: &[&str]) -> String {
    let args: Vec<String> = args.iter().map(ToString::to_string).collect();
    run_cli(&args).expect_err("refused")
}

#[test]
fn arguments_are_refused_in_typescript_order_and_words() {
    let cases: [(&[&str], &str); 9] = [
        (
            &["--x=1"],
            "Unknown option '--x'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--x\"",
        ),
        (
            &["frob"],
            "Unknown command \"frob\"; use facts, check or render.",
        ),
        (&["check"], "--report is required."),
        (&["check", "--report", "r"], "Choose --review or --repo."),
        (
            &["facts", "--repo", ".", "--review", "y"],
            "Choose --review or --repo.",
        ),
        (
            &["facts", "--config", "/nonexistent", "--repo", "."],
            "ENOENT: no such file or directory, open '/nonexistent'",
        ),
        (
            &["facts", "--config", ".", "--repo", "."],
            "EISDIR: illegal operation on a directory, read",
        ),
        (
            &["facts", "--repo", ".", "--project", "../x"],
            "Unsafe repository path: \"../x\"",
        ),
        (
            &["facts", "--repo", ".", "--cache", ""],
            "--cache requires a non-empty directory path.",
        ),
    ];
    for (args, expected) in cases {
        assert_eq!(refusal(args), expected, "{args:?}");
    }
}

#[test]
fn art_is_restricted_to_rendering_commands() {
    assert_eq!(
        refusal(&["check", "--report", "r", "--review", "d", "--art", "pics"]),
        "--art is only valid with report render or report check --render."
    );
    assert_eq!(
        refusal(&["render", "--report", "r", "--review", "d", "--art", ""]),
        "--art requires a non-empty directory path."
    );
}

#[test]
fn output_inside_the_analysed_repository_is_refused_before_anything_is_read() {
    let repo = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(repo.path()).unwrap();
    let out = root.join("out");
    let (root, out) = (root.to_str().unwrap(), out.to_str().unwrap());
    assert_eq!(
        refusal(&[
            "render",
            "--report",
            "/nonexistent",
            "--repo",
            root,
            "--out",
            out
        ]),
        format!("Store cache directory must be outside the analysed repository ({root}): {out}")
    );
    assert!(!Path::new(out).exists());
}

#[test]
fn a_picture_or_frame_on_a_side_asks_for_that_side() {
    let needs = |yaml: &str, side| check::needs_side(&parse_report_file(yaml).unwrap(), side);
    assert_eq!(
        needs("pictures: [1, {side: base}]", FlowSide::Base),
        Ok(true)
    );
    assert_eq!(needs("frame: {}", FlowSide::Head), Ok(true));
    assert_eq!(needs("frame: {}", FlowSide::Base), Ok(false));
    assert_eq!(needs("frame: null", FlowSide::Base), Ok(false));
    assert_eq!(
        needs("frame: null", FlowSide::Head).unwrap_err(),
        "Cannot read properties of null (reading 'side')"
    );
    assert_eq!(
        needs("pictures: 3", FlowSide::Head).unwrap_err(),
        "(doc.pictures ?? []).some is not a function"
    );
}

#[test]
fn a_report_that_cannot_be_read_says_why() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_str().unwrap();
    assert_eq!(
        check::read_report(path).unwrap_err(),
        format!("Cannot read {path}: {path} is not a regular file")
    );
    let missing = format!("{path}/none.yaml");
    assert_eq!(
        check::read_report(&missing).unwrap_err(),
        format!("Cannot read {missing}: ENOENT: no such file or directory, stat '{missing}'")
    );
}

#[test]
fn a_base_manifest_is_joined_to_the_captured_report() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    std::fs::write(repo.join("a.ts"), "export function f() {}\n").unwrap();
    git(&repo, &["init", "-q"]);
    commit(&repo, "a.ts");
    std::fs::write(
        dir.path().join("p.cpuprofile"),
        r#"{"nodes":[{"id":1,"callFrame":{"functionName":"(root)","scriptId":"0","url":"","lineNumber":-1,"columnNumber":-1}}],"startTime":0,"endTime":1,"samples":[1],"timeDeltas":[1]}"#,
    )
    .unwrap();
    let manifest = dir.path().join("runtime.json");
    std::fs::write(
        &manifest,
        r#"{"schemaVersion":1,"cpuProfilePath":"p.cpuprofile","bundles":[]}"#,
    )
    .unwrap();
    let manifest = manifest.to_str().unwrap();
    let line = [
        "facts",
        "--repo",
        repo.to_str().unwrap(),
        "--base",
        "HEAD",
        "--inputs",
        manifest,
        "--inputs-base",
        manifest,
        "--no-cache",
    ]
    .map(String::from);
    let (args, _) = parse_args_with_positionals(&line, OPTIONS).unwrap();
    let config = read_config(&args).unwrap();
    let layout = resolve_cache_layout(producer(), None, true, Some(&repo), None).unwrap();
    let mut cache = ReportCache::from_layout(layout);
    let identity = capture::resolve_identity(&args, &config, &cache).unwrap();
    let mut phases = PhaseReporter::new(false);
    let (data, _, _) = capture::acquire_bundle(
        &args,
        &config,
        identity.as_ref(),
        true,
        &ReportDemand::for_facts(None),
        &mut cache,
        &mut phases,
    )
    .unwrap();
    assert!(data.runtime.is_some());
    assert!(data.runtime_delta.is_some());
}

#[test]
fn the_cache_line_counts_what_is_on_disk() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    // Text that compresses little, so the bundle alone is large enough to show in the MB.
    let mut state = 1u64;
    for _ in 0..2 {
        let source: String = (0..8000)
            .map(|n| {
                state = state
                    .wrapping_mul(6_364_136_223_846_793_005)
                    .wrapping_add(1);
                format!("export const c{n} = \"{state:016x}\";\n")
            })
            .collect();
        std::fs::write(repo.join("a.ts"), source).unwrap();
        commit(&repo, "a.ts");
    }
    let cache_path = dir.path().join("cache");
    let line = [
        "facts",
        "--repo",
        repo.to_str().unwrap(),
        "--base",
        "HEAD~1",
        "--cache",
        cache_path.to_str().unwrap(),
    ]
    .map(String::from);
    let (args, _) = parse_args_with_positionals(&line, OPTIONS).unwrap();
    let layout =
        resolve_cache_layout(producer(), Some(&cache_path), false, Some(&repo), None).unwrap();
    let root = layout.cache_root.clone().unwrap();
    let mut cache = ReportCache::from_layout(layout);
    let config = read_config(&args).unwrap();
    let mut phases = PhaseReporter::new(false);
    facts::run(&args, &config, &mut cache, &mut phases).unwrap();
    let printed = cache.cache_line().unwrap().unwrap();

    let (stores, bundled): (Vec<_>, Vec<_>) = files(&root)
        .into_iter()
        .partition(|(path, _)| path.starts_with(root.join("engine-store")));
    let bundles: std::collections::BTreeSet<_> =
        bundled.iter().map(|(path, _)| path.parent()).collect();
    let bytes: u64 = stores.iter().chain(&bundled).map(|(_, size)| size).sum();
    let mb = to_fixed(bytes as f64 / (1024.0 * 1024.0), 1);
    assert_eq!(bundles.len(), 1);
    assert_ne!(mb, "0.0", "{bytes} bytes on disk");
    assert_eq!(
        printed,
        format!(
            "Cache: {} ({} stores, 1 bundles, {mb} MB)",
            root.display(),
            stores.len()
        )
    );
}

#[test]
fn query_refusal_precedes_history_limit_and_history_wording_differs_by_command() {
    let dir = tempfile::tempdir().unwrap();
    let report = dir.path().join("report.yaml");
    std::fs::write(
        &report,
        "barPicture:\n  query: {v: 1, steps: [[repositoryFiles], [attach, {kind: git-history-by-file, as: h}]]}\n  value: h.churn\n  unit: lines\n",
    )
    .unwrap();
    assert_eq!(
        refusal(&["check", "--query", "{}", "--history-limit", "0"]),
        "--query is only valid with report facts."
    );
    assert_eq!(
        refusal(&[
            "facts",
            "--query",
            r#"{"v":1,"steps":[["repositoryFiles"],["attach",{"kind":"git-history-by-file","as":"h"}]]}"#,
            "--repo",
            ".",
        ]),
        "A Git history query requires --base."
    );
    assert_eq!(
        refusal(&["check", "--report", report.to_str().unwrap(), "--repo", "."]),
        "A report Git history query requires --base."
    );
}

#[test]
fn bundle_is_persisted_before_check_options_rejects_bad_pictures() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    std::fs::write(repo.join("a.ts"), "export function f() {}\n").unwrap();
    git(&repo, &["init", "-q"]);
    commit(&repo, "a.ts");
    let report = dir.path().join("report.yaml");
    std::fs::write(&report, "pictures: 3\n").unwrap();
    let cache_path = dir.path().join("cache");
    let line = [
        "check",
        "--report",
        report.to_str().unwrap(),
        "--repo",
        repo.to_str().unwrap(),
        "--cache",
        cache_path.to_str().unwrap(),
    ]
    .map(String::from);
    let (args, _) = parse_args_with_positionals(&line, OPTIONS).unwrap();
    let layout =
        resolve_cache_layout(producer(), Some(&cache_path), false, Some(&repo), None).unwrap();
    let mut cache = ReportCache::from_layout(layout);
    let config = read_config(&args).unwrap();
    let mut phases = PhaseReporter::new(false);
    assert_eq!(
        check::run("check", &args, &config, &mut cache, &mut phases).unwrap_err(),
        "(doc.pictures ?? []).some is not a function"
    );
    let summary = cache.cache_line().unwrap().unwrap();
    assert!(summary.contains("1 bundles"), "{summary}");
}

#[test]
fn facts_cache_hit_skips_bundle_read_and_write() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    for body in ["export const a = 1;\n", "export const a = 2;\n"] {
        std::fs::write(repo.join("a.ts"), body).unwrap();
        commit(&repo, "a.ts");
    }
    let cache_path = dir.path().join("cache");
    let line = [
        "facts",
        "--repo",
        repo.to_str().unwrap(),
        "--base",
        "HEAD~1",
        "--cache",
        cache_path.to_str().unwrap(),
    ]
    .map(String::from);
    let (args, _) = parse_args_with_positionals(&line, OPTIONS).unwrap();
    let make_run = || {
        let layout =
            resolve_cache_layout(producer(), Some(&cache_path), false, Some(&repo), None).unwrap();
        (
            ReportCache::from_layout(layout),
            read_config(&args).unwrap(),
            PhaseReporter::new(false),
        )
    };
    let (mut first, first_config, mut first_phases) = make_run();
    assert_eq!(
        facts::run(&args, &first_config, &mut first, &mut first_phases).unwrap(),
        0
    );
    let (mut second, second_config, mut second_phases) = make_run();
    assert_eq!(
        facts::run(&args, &second_config, &mut second, &mut second_phases).unwrap(),
        0
    );
    let stats = second.stats_for_test();
    assert_eq!(stats.facts_hits, 1);
    assert_eq!(stats.bundle_hits, 0);
    assert_eq!(stats.bundle_misses, 0);
    assert_eq!(stats.bundle_writes, 0);
    assert_eq!(stats.store_writes, 0);
    assert!(stats.pruned.is_none());
    let summary = second.cache_line().unwrap().unwrap();
    assert!(summary.contains("1 bundles"), "{summary}");
}
