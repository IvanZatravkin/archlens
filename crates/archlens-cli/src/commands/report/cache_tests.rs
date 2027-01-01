use std::fs;
use std::path::Path;

use archlens_core::connectors::checks::sha256_hex;
use archlens_store::cache::{CacheRunStats, resolve_cache_layout};
use serde_json::{Value, json};

use super::{OPTIONS, cache::ReportCache, check, facts, read_config};
use crate::analysis::producer;
use crate::args::parse_args_with_positionals;
use crate::timings::PhaseReporter;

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

fn write_inputs(dir: &Path, head_rev: &str, ts_text: &str, hits: u64) -> String {
    let write = |name: &str, bytes: &[u8]| {
        fs::write(dir.join(name), bytes).unwrap();
        sha256_hex(bytes)
    };
    let ctor_off = ts_text.find("constructor").unwrap();
    let cpu = serde_json::to_vec(&json!({
        "nodes": [{"id": 1, "callFrame": {
            "functionName": "Idx", "url": "file:///repo/dist/a.js", "lineNumber": 1, "columnNumber": 2
        }}],
        "samples": [1], "timeDeltas": [500]
    }))
    .unwrap();
    let cov = serde_json::to_vec(&json!({
        "result": [{
            "scriptId": "1",
            "url": "file:///repo/dist/a.js",
            "functions": [{
                "functionName": "Idx",
                "ranges": [{"startOffset": ctor_off, "endOffset": ctor_off + 30, "count": hits}]
            }]
        }]
    }))
    .unwrap();
    let map = serde_json::to_vec(&json!({
        "version": 3,
        "sources": ["../a.ts"],
        "sourcesContent": [ts_text],
        "mappings": "AAAA;EACE;AACF"
    }))
    .unwrap();
    let cpu_sha = write("p.cpuprofile", &cpu);
    let cov_sha = write("coverage.json", &cov);
    let js_sha = write("a.js", ts_text.as_bytes());
    let map_sha = write("a.js.map", &map);
    let runtime = serde_json::to_vec(&json!({
        "schemaVersion": 1,
        "revision": head_rev,
        "cpuProfilePath": "p.cpuprofile",
        "cpuProfileSha256": cpu_sha,
        "coveragePath": "coverage.json",
        "coverageSha256": cov_sha,
        "bundles": [{
            "bundlePath": "a.js", "sha256": js_sha,
            "sourceMapPath": "a.js.map", "sourceMapSha256": map_sha
        }]
    }))
    .unwrap();
    let rt_sha = write("runtime.json", &runtime);
    let manifest = serde_json::to_vec(&json!({
        "schemaVersion": 1,
        "revision": head_rev,
        "inputs": [{"kind": "runtime", "path": "runtime.json", "sha256": rt_sha}]
    }))
    .unwrap();
    write("archlens-inputs.json", &manifest);
    dir.join("archlens-inputs.json")
        .to_string_lossy()
        .into_owned()
}

fn report_yaml_edit_reuses_provider_store(
    run_check: impl Fn() -> CacheRunStats,
    report_path: &Path,
    out_dir: &Path,
) {
    let yaml = fs::read_to_string(report_path).unwrap();
    let yaml = yaml
        .replace("Cache proof", "Edited cache proof")
        .replace("\"test.hits\": 0", "\"test.hits\": 4");
    fs::write(report_path, yaml).unwrap();
    let stats = run_check();
    assert_eq!((stats.store_hits, stats.store_writes), (1, 0));
    let text = fs::read_to_string(out_dir.join("report.txt")).unwrap();
    assert!(
        text.contains("Edited cache proof") && text.contains("No measured rows"),
        "{text}"
    );
}

#[test]
fn report_check_reuses_facts_bundle_cache_with_inputs_and_notices_changed_inputs() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    let inputs_dir = dir.path().join("inputs");
    let cache_dir = dir.path().join("cache");
    let out_dir = dir.path().join("out");
    fs::create_dir_all(&repo).unwrap();
    fs::create_dir_all(&inputs_dir).unwrap();
    git(&repo, &["init", "-q"]);
    fs::write(repo.join("tsconfig.json"), "{}").unwrap();
    commit(&repo, "tsconfig.json");
    let v1 = "export class Idx {\n  constructor() { return; }\n}\n";
    let v2 = "export class Idx {\n  constructor() { const x = 1; }\n}\n";
    fs::write(repo.join("a.ts"), v1).unwrap();
    commit(&repo, "a.ts");
    let base_rev = String::from_utf8(
        crate::commands::git_command(&repo, &["rev-parse", "HEAD"])
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap()
    .trim()
    .to_string();
    fs::write(repo.join("a.ts"), v2).unwrap();
    commit(&repo, "a.ts");
    let head_rev = String::from_utf8(
        crate::commands::git_command(&repo, &["rev-parse", "HEAD"])
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap()
    .trim()
    .to_string();

    let manifest = write_inputs(&inputs_dir, &head_rev, v2, 3);
    let repo_s = repo.to_string_lossy().into_owned();
    let cache_s = cache_dir.to_string_lossy().into_owned();
    let out_s = out_dir.to_string_lossy().into_owned();

    let run_with = |argv: &[&str]| {
        let line: Vec<String> = argv.iter().map(ToString::to_string).collect();
        let (args, _) = parse_args_with_positionals(&line, OPTIONS).unwrap();
        let config = read_config(&args).unwrap();
        let layout =
            resolve_cache_layout(producer(), Some(&cache_dir), false, Some(&repo), None).unwrap();
        let mut cache = ReportCache::from_layout(layout);
        let mut phases = PhaseReporter::new(false);
        let code = if argv[0] == "facts" {
            facts::run(&args, &config, &mut cache, &mut phases).unwrap()
        } else {
            check::run("check", &args, &config, &mut cache, &mut phases).unwrap()
        };
        assert_eq!(code, 0);
        cache.stats_for_test().clone()
    };

    let facts_stats = run_with(&[
        "facts", "--repo", &repo_s, "--base", &base_rev, "--head", &head_rev, "--inputs",
        &manifest, "--cache", &cache_s,
    ]);
    assert_eq!(facts_stats.bundle_writes, 1);

    // Get the exact fingerprint from the cached facts sidecar.
    let mut fp = String::new();
    for entry in fs::read_dir(cache_dir.join("report-bundles")).unwrap() {
        for sub in fs::read_dir(entry.unwrap().path()).unwrap() {
            let facts_path = sub.unwrap().path().join("facts.json");
            if let Ok(raw) = fs::read_to_string(facts_path)
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
                && let Some(text) = val["text"].as_str()
                && let Some(line) = text.lines().find(|l| l.starts_with("fingerprint:"))
            {
                fp = line.trim().to_string();
            }
        }
    }
    assert!(!fp.is_empty(), "cached facts should record fingerprint");

    let report_path = dir.path().join("report.yaml");
    fs::write(
        &report_path,
        format!(
            "format: archlens-report/1\nbaseRevision: {base_rev}\nheadRevision: {head_rev}\n{fp}\ntitle: Cache proof\nbarPicture:\n  query:\n    v: 1\n    steps:\n      - [extensions, {{kind: changed-function}}]\n      - [join, declaration]\n      - [attach, {{kind: cpu-profile-by-function, as: cpu}}]\n      - [attach, {{kind: istanbul-by-function, as: test}}]\n      - [where, {{gt: {{\"cpu.selfUs\": 0}}, gte: {{\"test.hits\": 0}}}}]\n  value: test.hits\n  unit: hits\n"
        ),
    )
    .unwrap();
    let report_s = report_path.to_string_lossy().into_owned();

    // `report check --inputs` reuses the bundle cached by `report facts --inputs`.
    let check_report = || {
        run_with(&[
            "check", "--report", &report_s, "--repo", &repo_s, "--base", &base_rev, "--head",
            &head_rev, "--inputs", &manifest, "--cache", &cache_s, "--render", "--out", &out_s,
        ])
    };
    let check_stats = check_report();
    assert_eq!(check_stats.bundle_hits, 1);
    assert_eq!(check_stats.bundle_writes, 0);
    let first_txt = fs::read_to_string(out_dir.join("report.txt")).unwrap();
    assert!(
        first_txt.contains("Idx.constructor (a.ts:2)\t3 hits"),
        "{first_txt}"
    );

    report_yaml_edit_reuses_provider_store(check_report, &report_path, &out_dir);

    // Changing the V8 coverage input invalidates the cache key and updates the rendered row.
    write_inputs(&inputs_dir, &head_rev, v2, 11);
    let updated_stats = check_report();
    assert_eq!(updated_stats.bundle_hits, 0);
    assert_eq!(updated_stats.bundle_misses, 1);
    assert_eq!(updated_stats.bundle_writes, 1);
    assert_eq!(updated_stats.store_hits, 0);
    assert_eq!(updated_stats.store_misses, 1);
    assert_eq!(updated_stats.store_writes, 1);
    let second_txt = fs::read_to_string(out_dir.join("report.txt")).unwrap();
    assert!(
        second_txt.contains("Idx.constructor (a.ts:2)\t11 hits"),
        "{second_txt}"
    );
}
