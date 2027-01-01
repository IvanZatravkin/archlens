//! Expected values are what `dist` of `src/runtime/delta.ts` returns for the same inputs.

use super::*;
use archlens_core::runtime::model::{RuntimeFolderFact, RuntimeRouteFact};

fn profile(routes: &[(&str, f64)], folders: &[(&str, f64)]) -> RuntimeFacts {
    RuntimeFacts {
        schema_version: 1,
        view: "runtime-routes".to_string(),
        head_revision: Some("aaaa1111".to_string()),
        profile_revision: Some("aaaa1111".to_string()),
        command: Some("node run.cjs".to_string()),
        chrome_version: None,
        folder_depth: 2,
        coverage_missing: false,
        unmapped_scripts: 0,
        ambiguous_sources: 0,
        breakdown: archlens_core::runtime::model::RuntimeTimeBreakdown {
            total_ms: 100.0,
            captured_ms: 80.0,
            external_ms: 10.0,
            unmapped_ms: 10.0,
            captured_share: 0.8,
            external_share: 0.1,
            unmapped_share: 0.1,
        },
        routes: routes
            .iter()
            .map(|&(caller, share)| RuntimeRouteFact {
                caller_folder: caller.to_string(),
                callee_folder: "src/callee".to_string(),
                union_ms: share * 100.0,
                share,
                calls: Some(1.0),
                no_import: false,
                file_pairs: None,
                landings: None,
            })
            .collect(),
        folders: folders
            .iter()
            .map(|&(folder, share)| RuntimeFolderFact {
                folder: folder.to_string(),
                self_ms: share * 100.0,
                self_share: share,
                stack_ms: None,
                stack_share: None,
                calls: Some(Some(1.0)),
            })
            .collect(),
        subfolders: None,
        file_pairs: None,
        status_lines: Vec::new(),
    }
}

#[test]
fn scenario_commands_drop_only_the_paths_that_vary_between_runs() {
    assert_eq!(
        normalize_scenario_command(
            "/usr/bin/node  p/browser-probe.cjs --out /tmp/a/ --repo=/r/w --n 3",
            &[],
            true,
            None
        ),
        "/usr/bin/node p/browser-probe.cjs --n 3"
    );
    assert_eq!(
        normalize_scenario_command(
            "run --repo=/r/w/ --out /tmp/a/ /m/d",
            &["/m/d".to_string()],
            false,
            Some("/r/w")
        ),
        "run --out /tmp/a <path>"
    );
}

/// Expected verdicts, deltas and claim note are what `dist/runtime/delta.js` returns.
#[test]
fn runtime_delta_classifies_hotter_cooler_new_gone_and_within_noise() {
    let base = profile(
        &[
            ("src/hot", 0.05),
            ("src/cool", 0.25),
            ("src/gone", 0.05),
            ("src/steady", 0.10),
        ],
        &[("src/hot", 0.05), ("src/cool", 0.25), ("src/steady", 0.10)],
    );
    let head = profile(
        &[
            ("src/hot", 0.25),
            ("src/cool", 0.05),
            ("src/new", 0.05),
            ("src/tiny", 0.005),
            ("src/steady", 0.11),
        ],
        &[("src/hot", 0.25), ("src/cool", 0.05), ("src/steady", 0.11)],
    );
    let out = build_runtime_delta(CompareRuntimeInput {
        head: &head,
        base: Some(&base),
        threshold: None,
        ancestry: None,
        scenario: None,
        base_strip_paths: Vec::new(),
        head_strip_paths: Vec::new(),
        base_source_root: None,
        head_source_root: None,
    })
    .unwrap();
    assert_eq!(
        out.claim_note,
        "2 hotter and 2 cooler routes (1 new, 1 gone); 1 hotter and 1 cooler folders; 1 small routes (under 1%) appeared or disappeared, within noise"
    );
    let routes: Vec<(&str, &str, &str, Option<f64>)> = out
        .routes
        .iter()
        .map(|r| {
            (
                r.caller_folder.as_str(),
                r.presence.as_str(),
                r.verdict.as_str(),
                r.share_delta,
            )
        })
        .collect();
    assert_eq!(
        routes,
        [
            ("src/cool", "both", "cooler", Some(-0.2)),
            ("src/hot", "both", "hotter", Some(0.2)),
            ("src/gone", "gone", "cooler", Some(-0.05)),
            ("src/new", "new", "hotter", Some(0.05)),
            ("src/steady", "both", "within-noise", Some(0.01)),
            ("src/tiny", "new", "within-noise", Some(0.005)),
        ]
    );
    let folders: Vec<(&str, &str, &str, Option<f64>)> = out
        .folders
        .iter()
        .map(|f| {
            (
                f.folder.as_str(),
                f.presence.as_str(),
                f.verdict.as_str(),
                f.self_share_delta,
            )
        })
        .collect();
    assert_eq!(
        folders,
        [
            ("src/cool", "both", "cooler", Some(-0.2)),
            ("src/hot", "both", "hotter", Some(0.2)),
            ("src/steady", "both", "within-noise", Some(0.01)),
        ]
    );
}
